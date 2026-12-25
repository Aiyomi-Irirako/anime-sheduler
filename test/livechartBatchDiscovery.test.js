import test from 'node:test';
import assert from 'node:assert/strict';
import { DateTime } from 'luxon';
import { createDiscoveryController } from '../src/livechartDiscovery.js';

const zone = 'Europe/Berlin';
const releasedAt = '2026-12-24T15:00:00.000Z';
const nextAt = '2026-12-26T15:00:00.000Z';
const tracks = (type, code) => `<span><svg><use href="#icon:${type}"></use></svg></span>
  <span data-tracklist-json="{&quot;${code}&quot;:[]}"></span>`;

function overview(id, scheduleId, { label = 'Released', language = 'de', timestamp } = {}) {
  const countdown = timestamp ? `<time data-timestamp="${DateTime.fromISO(timestamp).toSeconds()}"></time>` : '';
  return `<article data-release-schedule-release-schedule-id="${scheduleId}">
    <a href="/anime/${id}/schedules/${scheduleId}" title="Streaming: Dubbed, Subbed">${label}${countdown}</a>
    ${tracks('audio', language)}${tracks('subtitles', language)}
    <span class="lc-text-contextual-accent">Netflix</span>
  </article>`;
}

function batchDetails(date, released = true) {
  return `<div class="lcm3-card">
    <div class="lc-countdown-grid" data-controller="countdown-bar"
      data-countdown-bar-timestamp="${released ? 0 : DateTime.fromISO(date).toSeconds()}">
      ${released ? '<div class="lc-countdown-grid__placeholder">Released</div>' : ''}
    </div>
    <div class="my-16dp lcm3-divider"></div>
    <div class="flex justify-center">
      <a href="/schedule?date=${date.slice(0, 10)}">All 3 EPs ·
        <time datetime="${date}" data-formatted-temporal-format="release" data-formatted-temporal-precision="4"></time>
      </a>
    </div>
  </div>`;
}

const detail = '<div><div>Premiere</div><time datetime="2026-11-06">Nov 6, 2026</time></div>';

function setup(schedules, batches) {
  const entries = [];
  const urls = [];
  let time = DateTime.fromISO('2026-12-25T06:00:00', { zone });
  let discovery = {};
  const store = {
    getSettings: () => ({ timeZone: zone, liveChartDiscoverySeason: 'fall-2026' }),
    getDiscovery: () => discovery,
    updateDiscovery: async (state) => { discovery = { ...discovery, ...state }; },
    listSeries: () => entries,
    upsertSeries: async (series) => entries.push(series)
  };
  const fetchHtml = async (value) => {
    const url = new URL(value);
    urls.push(url.pathname);
    if (url.pathname === '/fall-2026/all') return [...schedules.keys()].map((id) =>
      `<article data-anime-id="${id}" data-english="Title ${id}"><div class="anime-episodes">3 eps</div></article>`).join('');
    const [, id, scheduleId] = url.pathname.match(/^\/anime\/(\d+)(?:\/schedules(?:\/(\d+))?)?$/);
    if (scheduleId) {
      const batch = batches.get(scheduleId);
      if (batch instanceof Error) throw batch;
      return batch || '';
    }
    return url.pathname.endsWith('/schedules') ? schedules.get(id) : detail;
  };
  const controller = createDiscoveryController(store, { now: () => time, fetchHtml });
  return { entries, urls, controller, advance: () => { time = time.plus({ days: 1 }); } };
}

test('discovery records a verified recent German complete batch without scheduling a historical announcement', async () => {
  const { entries, controller, urls, advance } = setup(new Map([
    ['12740', overview('12740', '21206')],
    ['12741', overview('12741', '21207', { label: 'Release ended with EP1' })],
    ['12742', overview('12742', '21208', { language: 'en' })],
    ['12743', overview('12743', '21209')]
  ]), new Map([
    ['21206', batchDetails(releasedAt)],
    ['21207', batchDetails(releasedAt)],
    ['21208', batchDetails(releasedAt)],
    ['21209', batchDetails('2026-11-06T15:00:00Z')]
  ]));

  assert.deepEqual(await controller.start(), { checked: 4, added: 1, skipped: 3, failed: 0 });
  assert.equal(entries.length, 1);
  const [discovered] = entries;
  assert.equal(discovered.status, 'finished');
  assert.equal(discovered.enabled, false);
  assert.equal(discovered.nextEpisode, null);
  assert.equal(discovered.nextDate, '');
  assert.deepEqual(discovered.languageTracks, []);
  assert.deepEqual(discovered.discoveredRelease, {
    at: releasedAt, episodeCount: 3, service: 'Netflix', subtitle: true, dub: true, scheduleId: '21206'
  });
  assert.ok(!urls.some((url) => /21207$|21208$/.test(url)));

  advance();
  urls.length = 0;
  assert.equal((await controller.start()).added, 0);
  assert.ok(!urls.some((url) => url.includes('/12740')));
});

test('discovery takes the batch date and episode count from detail before release', async () => {
  const { entries, controller, urls } = setup(new Map([
    ['12740', overview('12740', '21206', { label: 'Date to be announced' })],
    ['12741', overview('12741', '21207', { label: 'All 3 EPs', timestamp: nextAt }) + overview('12741', '21208')]
  ]), new Map([['21206', batchDetails(nextAt, false)], ['21208', batchDetails(releasedAt)]]));

  assert.deepEqual(await controller.start(), { checked: 2, added: 2, skipped: 0, failed: 0 });
  for (const series of entries) {
    assert.equal(series.enabled, true);
    assert.equal(series.nextEpisode, 1);
    assert.equal(series.nextDate, '2026-12-26');
    assert.equal(series.releaseTime, '16:00');
    assert.equal(series.episodeBatchSize, 3);
    assert.equal(series.weekly, false);
    assert.equal(series.discoveredRelease, undefined);
    assert.equal(series.languageTracks[0].episodeBatchSize, 3);
  }
  assert.deepEqual(urls.filter((url) => /\/schedules\/\d+$/.test(url)), ['/anime/12740/schedules/21206']);
});

test('a rate limit on a schedule detail stops discovery before fetching further titles', async () => {
  const error = Object.assign(new Error('LiveChart rate limited'), { status: 429 });
  const { entries, controller, urls } = setup(new Map([
    ['12740', overview('12740', '21206')],
    ['12741', overview('12741', '21207')]
  ]), new Map([['21206', error]]));

  assert.equal(await controller.start(), null);
  assert.equal(controller.status().error, 'LiveChart rate limited');
  assert.deepEqual(entries, []);
  assert.deepEqual(urls, ['/fall-2026/all', '/anime/12740/schedules', '/anime/12740/schedules/21206']);
});
