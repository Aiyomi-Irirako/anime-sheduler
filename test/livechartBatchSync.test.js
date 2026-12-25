import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DateTime } from "luxon";
import { fetchLiveChartEpisodes } from "../src/livechart.js";
import { fetchLiveChartSeriesDraft } from "../src/livechartImport.js";
import { syncOneSeriesFromLiveChart } from "../src/livechartSync.js";
import { listUpcoming } from "../src/schedule.js";
import { createStore } from "../src/store.js";

const now = DateTime.fromISO("2026-12-24T06:00:00+01:00", { setZone: true });
const releaseAt = "2026-12-24T15:00:00Z";
const animeUrl = "https://www.livechart.me/anime/12740";
const overviewUrl = `${animeUrl}/schedules`;
const netflixUrl = `${overviewUrl}/21206`;
const settings = { preferredScheduleLanguage: "de", enabledLanguageCodes: ["de"], timeZone: "Europe/Berlin" };
const aggregate = (id, label, subtitle = "de") => `
  <article data-release-schedule-release-schedule-id="${id}">
    <a href="/anime/12740/schedules/${id}" title="Streaming: Dubbed, Subbed">
      <span data-label="${label}">${label}</span>
    </a>
    <span><svg><use href="#icon:audio"></use></svg></span>
    <span data-tracklist-json='{"de":["German"]}'></span>
    <span><svg><use href="#icon:subtitles"></use></svg></span>
    <span data-tracklist-json='{"${subtitle}":["Subtitle language"]}'></span>
    <span class="lc-text-contextual-accent">Netflix</span>
  </article>`;
const animePage = '<meta property="og:title" content="GROTESQQQUE | LiveChart.me">';
const schedulePage = `
  <div class="p-16dp lcm3-card lcm3-card--elevated">
    <div class="lc-countdown-grid" data-controller="countdown-bar"
      data-countdown-bar-timestamp="${DateTime.fromISO(releaseAt).toSeconds()}">
      <div data-countdown-bar-target="days">?</div>
    </div>
    <div class="my-16dp lcm3-divider"></div>
    <div class="flex justify-center">
      <a href="/schedule?date=2026-12-24">All 3 EPs ·
        <time datetime="${releaseAt}" data-controller="formatted-temporal"
          data-formatted-temporal-format="release" data-formatted-temporal-precision="4">Thu 3:00 PM</time>
      </a>
    </div>
  </div>`;

function fakeFetch(overview, detail = schedulePage) {
  const requests = [];
  return {
    requests,
    fetchHtml: async (url) => {
      requests.push(url);
      if (url === animeUrl) return animePage;
      if (url === overviewUrl) return overview;
      if (url === netflixUrl) return detail;
      throw new Error(`Unexpected fixture URL: ${url}`);
    }
  };
}

test("the selected detail page supplies the upcoming Netflix batch and its local release time", async () => {
  const { requests, fetchHtml } = fakeFetch(aggregate("21206", "TBA") + aggregate("21207", "TBA", "en"));
  const draft = await fetchLiveChartSeriesDraft(netflixUrl, { settings, now, fetchHtml });
  assert.equal(draft.nextEpisode, 1);
  assert.equal(draft.episodeCount, 3);
  assert.equal(draft.episodeBatchSize, 3);
  assert.equal(draft.weekly, false);
  assert.equal(draft.nextDate, "2026-12-24");
  assert.equal(draft.releaseTime, "16:00");
  assert.deepEqual(requests, [animeUrl, overviewUrl, netflixUrl]);
});

test("an existing entry awaiting its release gets the whole batch in the calendar through regular LiveChart sync", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "anime-german-batch-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createStore(path.join(directory, "isolated-db.json"));
  await store.init();
  await store.updateSettings({ ...store.getSettings(), ...settings });
  const series = await store.upsertSeries({
    title: "GROTESQQQUE", scheduleLink: netflixUrl, liveChartLanguageStrict: true,
    liveChartImportLanguage: "de", enabled: true, nextEpisode: null, weekly: true
  });
  const { requests, fetchHtml } = fakeFetch(aggregate("21206", "TBA"));
  await syncOneSeriesFromLiveChart(store, series, {
    now, overwriteSchedule: true,
    fetchEpisodes: (url, options) => fetchLiveChartEpisodes(url, { ...options, fetchHtml })
  });
  const saved = store.getSeries(series.id);
  assert.deepEqual([saved.nextDate, saved.releaseTime, saved.nextEpisode, saved.episodeCount, saved.weekly],
    ["2026-12-24", "16:00", 1, 3, false]);
  assert.equal(saved.languageTracks.find((track) => track.code === "de").weekly, false);
  assert.deepEqual(listUpcoming([saved], settings, 1, now).map(({ release }) => [release.episode, release.episodeEnd]),
    [[1, 3], [1, 3]]);
  assert.deepEqual(requests, [overviewUrl, netflixUrl, animeUrl]);
});

test("an already released whole batch cannot become a pending release in normal sync", async () => {
  const { requests, fetchHtml } = fakeFetch(aggregate("21206", "Released"));
  const live = await fetchLiveChartEpisodes(netflixUrl, {
    fetchHtml, nowTimestamp: now.plus({ days: 1 }).toSeconds(), preferredLanguageCodes: ["de"],
    enabledLanguageCodes: ["de"], requirePreferredLanguage: true
  });
  assert.equal(live.nextEpisode, null);
  assert.equal(live.mainFinished, true);
  assert.deepEqual(live.languageTracks, []);
  assert.deepEqual(requests, [overviewUrl, animeUrl]);
});

test("an existing undated title can record a newly released batch without adding a pending schedule or notices", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "anime-german-archived-batch-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = createStore(path.join(directory, "isolated-db.json"));
  await store.init();
  await store.updateSettings({ ...store.getSettings(), ...settings });
  const create = (title, overrides = {}) => store.upsertSeries({
    title, scheduleLink: netflixUrl, liveChartLanguageStrict: true, liveChartImportLanguage: "de",
    status: "planned", enabled: true, nextEpisode: null, weekly: true, ...overrides
  });
  const series = await create("GROTESQQQUE");
  const { requests, fetchHtml } = fakeFetch(aggregate("21206", "Released"),
    schedulePage.replace(DateTime.fromISO(releaseAt).toSeconds(), "0")
      .replace('<div data-countdown-bar-target="days">?</div>', '<div class="lc-countdown-grid__placeholder">Released</div>'));
  const after = now.plus({ days: 1 });
  await syncOneSeriesFromLiveChart(store, series, {
    now: after, overwriteSchedule: true,
    fetchEpisodes: (url, options) => fetchLiveChartEpisodes(url, { ...options, fetchHtml })
  });
  const saved = store.getSeries(series.id);
  assert.deepEqual(saved.discoveredRelease, {
    at: "2026-12-24T15:00:00.000Z", episodeCount: 3, service: "Netflix", scheduleId: "21206",
    subtitle: true, dub: true
  });
  assert.equal(saved.enabled, false);
  assert.equal(saved.status, "finished");
  assert.equal(saved.finishedAt, "2026-12-24T15:00:00.000Z");
  assert.equal(saved.nextEpisode, null);
  assert.equal(saved.nextDate, "");
  assert.equal(saved.episodeCount, 3);
  assert.deepEqual(saved.lateDubNotices, []);
  assert.deepEqual(saved.releaseCompletionNotices, []);
  assert.deepEqual(listUpcoming([saved], settings, 2, after), []);
  assert.deepEqual(requests, [overviewUrl, netflixUrl, animeUrl]);

  // A later overview can show the dated batch without its Released label.
  await syncOneSeriesFromLiveChart(store, saved, {
    now: after.plus({ days: 1 }), overwriteSchedule: true,
    fetchEpisodes: async () => ({ lateDubReleases: [{
      languageCode: "de", episode: 1, episodeEnd: 3, releaseAt: saved.discoveredRelease.at
    }] })
  });
  assert.equal(store.getSeries(saved.id).enabled, false);
  assert.deepEqual(store.getSeries(saved.id).discoveredRelease, saved.discoveredRelease);
  assert.deepEqual(store.getSeries(saved.id).lateDubNotices, []);

  // An entry with a date has the regular finale handling and does not need
  // an extra lookup to rediscover an already tracked release.
  requests.length = 0;
  const scheduled = await store.upsertSeries({
    ...saved, status: "planned", enabled: true, nextEpisode: 1, nextDate: "2026-12-24", releaseTime: "16:00"
  });
  assert.equal(scheduled.discoveredRelease, undefined);
  await syncOneSeriesFromLiveChart(store, scheduled, {
    now: after, overwriteSchedule: true,
    fetchEpisodes: (url, options) => fetchLiveChartEpisodes(url, { ...options, fetchHtml })
  });
  assert.equal(store.getSeries(scheduled.id).discoveredRelease, undefined);
  assert.deepEqual(requests, [overviewUrl, animeUrl]);
});
