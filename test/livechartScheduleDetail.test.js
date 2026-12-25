import assert from 'node:assert/strict';
import test from 'node:test';
import { DateTime } from 'luxon';
import { enrichGermanBatchSchedules } from '../src/livechartScheduleDetail.js';

const now = DateTime.fromISO('2026-12-25T06:00:00+01:00', { setZone: true });
const schedules = 'https://www.livechart.me/anime/12740/schedules';

function overviewRow(overrides = {}) {
  return {
    scheduleId: '21206', title: 'Streaming: Subbed', isSubbed: true,
    subtitleCodes: ['de', 'en'], services: ['Netflix'], dateLabel: 'Released',
    isReleased: true, timestamp: Number.MAX_SAFE_INTEGER, episode: null, ...overrides
  };
}

function detailPage({ label = 'All 3 EPs', date = '2026-12-24T15:00:00Z', countdown = 0,
  confirmation = 'Released', precision = 4, elsewhere = '' } = {}) {
  return `<main>${elsewhere}
    <div class="p-16dp lcm3-card lcm3-card--elevated">
      <div class="lc-countdown-grid" data-controller="countdown-bar" data-countdown-bar-timestamp="${countdown}">
        <div class="lc-countdown-grid__placeholder">${confirmation}</div>
      </div>
      <div class="my-16dp lcm3-divider"></div>
      <div class="flex justify-center"><a href="/schedule?date=${date.slice(0, 10)}">${label} ·
        <time datetime="${date}" data-controller="formatted-temporal" data-formatted-temporal-format="release"
          data-formatted-temporal-precision="${precision}">Thu 3:00 PM</time></a>
      </div>
    </div></main>`;
}

test('recovers the exact German batch from the matching Released schedule detail', async () => {
  const row = overviewRow();
  const requests = [];
  const [verified] = await enrichGermanBatchSchedules([row], schedules, { now, fetchHtml: async url => {
    requests.push(url);
    return detailPage({ elsewhere: '<p>Premiere <time datetime="2026-11-06T00:00:00Z">Nov 6</time></p>' });
  } });
  assert.deepEqual(requests, [`${schedules}/21206`]);
  assert.equal(verified.verifiedBatchDetail, true);
  assert.equal(verified.timestamp, DateTime.fromISO('2026-12-24T15:00:00Z').toSeconds());
  assert.equal(verified.precision, 4);
  assert.equal(verified.episode, 1);
  assert.equal(verified.episodeEnd, 3);
  assert.equal(verified.batchEpisodeCount, 3);
  assert.equal(verified.batch, true);
  assert.equal(verified.isReleased, true);
  assert.deepEqual(verified.services, ['Netflix']);
  assert.equal(row.episode, null);
});

test('reads only a full batch and its exact timestamp from a single countdown card', async () => {
  const detached = `<div class="lc-countdown-grid" data-controller="countdown-bar"></div>
    <p>All 3 EPs · <time datetime="2026-12-24T15:00:00Z" data-formatted-temporal-format="release"
      data-formatted-temporal-precision="4">Thu</time></p>`;
  for (const html of [detached, detailPage({ label: 'EP 3' }), detailPage({ precision: 3 }),
    detailPage({ date: '2026-12-24T15:00:00' }), detailPage({ label: 'All 10001 EPs' }),
    detailPage({ date: '2026-11-06T15:00:00Z' }), detailPage() + detailPage()]) {
    const row = overviewRow();
    const [result] = await enrichGermanBatchSchedules([row], schedules, { now, fetchHtml: async () => html });
    assert.equal(result, row);
  }
});

test('requires a live countdown to supersede a contradictory Released label for a future batch', async () => {
  const row = overviewRow();
  const date = '2026-12-26T20:00:00+01:00';
  const [contradiction] = await enrichGermanBatchSchedules([row], schedules, { now, fetchHtml: async () => detailPage({ date }) });
  assert.equal(contradiction, row);
  const timestamp = DateTime.fromISO(date).toSeconds();
  const [result] = await enrichGermanBatchSchedules([row], schedules, { now,
    fetchHtml: async () => detailPage({ date, countdown: timestamp, confirmation: '' }) });
  assert.equal(result.verifiedBatchDetail, true);
  assert.equal(result.timestamp, timestamp);
  assert.equal(result.isReleased, false);
  assert.equal(result.dateLabel, 'All 3 EPs');
});

test('skips foreign, previews, cinema, known old rows and complete future cards and limits detail requests', async () => {
  const rows = [
    overviewRow({ scheduleId: '1' }),
    overviewRow({ scheduleId: '2' }),
    overviewRow({ scheduleId: '3', isReleased: false, dateLabel: 'Coming soon', subtitleCodes: ['en'],
      isSubbed: false, isDub: true, audioCodes: ['de'], title: 'Streaming: Dubbed' }),
    overviewRow({ scheduleId: '4', dateLabel: 'Release ended' }),
    overviewRow({ scheduleId: '5', subtitleCodes: ['en'] }),
    overviewRow({ scheduleId: '6', title: 'Theaters: Subbed' }),
    overviewRow({ scheduleId: '7', timestamp: now.minus({ days: 3 }).toSeconds() }),
    overviewRow({ scheduleId: '8', isReleased: false, timestamp: now.plus({ days: 3 }).toSeconds(), episode: 1 }),
    overviewRow({ scheduleId: '9', isReleased: false, precision: 3, partialDate: '2026-12-26', episode: 1 }),
    overviewRow({ scheduleId: '10', services: [] }),
    overviewRow({ scheduleId: '../11' })
  ];
  const requests = [];
  const results = await enrichGermanBatchSchedules(rows, schedules, { now, fetchHtml: async url => {
    requests.push(url);
    return detailPage();
  } });
  assert.deepEqual(requests, [`${schedules}/3`, `${schedules}/2`]);
  assert.deepEqual(results.filter(row => row.verifiedBatchDetail).map(row => row.scheduleId), ['2', '3']);
  assert.equal(results[2].isDub, true);
});

test('uses a canonical selected URL and avoids past requests when the caller disables them', async () => {
  const released = overviewRow();
  const future = overviewRow({ scheduleId: '21207', isReleased: false, dateLabel: 'Coming soon' });
  const requests = [];
  const date = '2026-12-26T15:00:00Z';
  const fetchHtml = async url => {
    requests.push(url);
    return detailPage({ date, confirmation: '' });
  };
  const rows = [released, future];
  assert.equal(await enrichGermanBatchSchedules(rows, 'https://example.com/anime/12740/schedules', { now, fetchHtml }), rows);
  assert.equal(await enrichGermanBatchSchedules(rows, `${schedules}/21206`, { now, fetchHtml, pastHours: 0 }), rows);
  const [past, next] = await enrichGermanBatchSchedules(rows, 'http://livechart.me/anime/012740/schedules/021207',
    { now, fetchHtml, pastHours: 0 });
  assert.equal(past, released);
  assert.equal(next.verifiedBatchDetail, true);
  assert.deepEqual(requests, [`${schedules}/21207`]);
});

test('keeps overview data on an ordinary detail failure and propagates LiveChart pauses', async () => {
  const row = overviewRow();
  const [unmodified] = await enrichGermanBatchSchedules([row], schedules, { now,
    fetchHtml: async () => { throw new Error('Temporary request failure'); } });
  assert.equal(unmodified, row);
  for (const status of [403, 429]) {
    const error = Object.assign(new Error('LiveChart paused'), { status });
    await assert.rejects(enrichGermanBatchSchedules([row], schedules, { now, fetchHtml: async () => { throw error; } }), error);
  }
});
