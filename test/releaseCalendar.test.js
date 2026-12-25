import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { load } from "cheerio";
import { DateTime, Settings } from "luxon";
import {
  checkCompletionAnnouncements,
  checkCompletionDigestAnnouncements,
  checkDueAnnouncements,
  checkReleaseCompletionAnnouncements
} from "../src/scheduler.js";
import { createStore } from "../src/store.js";
import { createWebApp } from "../src/web.js";

test("the calendar uses the configured local dates and keeps the Discord summary period independent", async (t) => {
  const originalNow = Settings.now;
  Settings.now = () => Date.parse("2026-11-19T23:30:00Z");
  t.after(() => { Settings.now = originalNow; });

  const data = {
    settings: { timeZone: "Europe/Berlin", lookaheadDays: 3 },
    series: [
      { id: "past", title: "Previous release", enabled: true, nextDate: "2026-11-19", releaseTime: "23:55", nextEpisode: 1 },
      { id: "today", title: "Today's original", enabled: true, nextDate: "2026-11-20", releaseTime: "", nextEpisode: 3 },
      { id: "tomorrow", title: "Tomorrow's original", enabled: true, nextDate: "2026-11-21", releaseTime: "18:30", nextEpisode: 5 },
      { id: "dub", title: "Later dub", enabled: true, status: "finished", episodeCount: 9, languageTracks: [
        { code: "de", enabled: true, nextDate: "2026-11-22", releaseTime: "23:55", nextEpisode: 9 }
      ] },
      { id: "outside", title: "After the period", enabled: true, nextDate: "2026-11-23", releaseTime: "", nextEpisode: 7 }
    ]
  };
  const discord = { enabled: false, post() { assert.fail("Loading the calendar must not post to Discord"); } };
  const app = createWebApp({ snapshot: () => data }, discord);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const headers = process.env.WEB_PASSWORD ? {
    Authorization: `Basic ${Buffer.from(`${process.env.WEB_USER || "admin"}:${process.env.WEB_PASSWORD}`).toString("base64")}`
  } : {};
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    assert.equal(response.status, 200);
    return response;
  };

  const calendar = load(await (await get("/calendar")).text());
  assert.deepEqual(calendar(".upcoming-day-header span").map((_, date) => calendar(date).text()).get(),
    ["20 Nov 2026", "21 Nov 2026", "22 Nov 2026"]);
  assert.deepEqual(calendar(".upcoming-list a").map((_, link) => calendar(link).attr("href")).get(),
    ["/series/today", "/series/tomorrow", "/series/dub"]);
  assert.match(calendar(".upcoming-list").first().text(), /time missing/);
  assert.match(calendar(".upcoming-list").last().text(), /Episode 09\/9 \(German\)/);
  assert.match(calendar(".upcoming-list").last().text(), /23:55/);

  const dashboard = load(await (await get("/")).text());
  assert.equal(dashboard("nav a[href='/calendar']").text(), "Calendar");
  assert.equal(dashboard(".upcoming-list a[href='/series/dub']").length, 0);
  const { upcoming } = await (await get("/api/upcoming")).json();
  assert.deepEqual(upcoming.map(({ id }) => id), ["today", "tomorrow"]);

  data.settings.lookaheadDays = 1;
  const shorter = load(await (await get("/calendar")).text());
  assert.deepEqual(shorter(".upcoming-list a").map((_, link) => shorter(link).attr("href")).get(),
    ["/series/today"]);
});

test("recovered batch keeps its actual local release date after reload without Discord announcements", async (t) => {
  const originalNow = Settings.now;
  const discoveryTime = DateTime.fromISO("2026-12-25T06:10:00+01:00");
  Settings.now = () => discoveryTime.toMillis();
  t.after(() => { Settings.now = originalNow; });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "anime-sheduler-calendar-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "isolated-db.json");
  const store = createStore(file);
  await store.init();
  await store.updateSettings({ ...store.getSettings(), timeZone: "Europe/Berlin", automaticDiscordPostsEnabled: true });
  const release = {
    at: "2026-12-24T15:00:00.000Z", episodeCount: 3, service: "Netflix",
    subtitle: true, dub: true, scheduleId: "21206"
  };
  await store.upsertSeries({
    id: "batch", title: "GROTESQQQUE", service: "Netflix", enabled: false, status: "finished",
    episodeCount: 3, discoveredRelease: release
  });
  const reopened = createStore(file);
  await reopened.init();
  assert.deepEqual(reopened.getSeries("batch").discoveredRelease, release);

  const server = createWebApp(reopened, { enabled: false }).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const headers = process.env.WEB_PASSWORD ? {
    Authorization: `Basic ${Buffer.from(`${process.env.WEB_USER || "admin"}:${process.env.WEB_PASSWORD}`).toString("base64")}`
  } : {};
  const get = async (route) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { headers });
    assert.equal(response.status, 200);
    return response;
  };
  const calendar = load(await (await get("/calendar")).text());
  const recent = calendar("time[datetime='2026-12-24T15:00:00.000Z']").closest("li");
  assert.match(recent.text(), /24 Dec 2026 16:00/);
  assert.match(recent.text(), /GROTESQQQUE/);
  assert.match(recent.text(), /All 3 episodes · German audio and German subtitles/);
  assert.match(recent.text(), /Netflix/);
  const { upcoming } = await (await get("/api/upcoming")).json();
  assert.deepEqual(upcoming, []);

  let sends = 0;
  const discord = { enabled: true, ready: true, post() { sends += 1; throw new Error("Unexpected Discord post"); } };
  assert.equal((await checkDueAnnouncements(reopened, discord, { now: discoveryTime })).posted, 0);
  assert.equal((await checkCompletionAnnouncements(reopened, discord, { now: discoveryTime.plus({ weeks: 2 }) })).posted, 0);
  const completed = reopened.getSeries("batch");
  await reopened.upsertSeries({
    ...completed,
    completionNotifiedAt: discoveryTime.toISO(),
    releaseCompletionNotices: [{ languageCode: "de", detectedAt: discoveryTime.toISO(), episodeStart: 1, episodeEnd: 3 }]
  });
  assert.equal((await checkReleaseCompletionAnnouncements(reopened, discord, { now: discoveryTime })).posted, 0);
  assert.equal((await checkCompletionDigestAnnouncements(reopened, discord, { now: discoveryTime.plus({ weeks: 2 }) })).posted, 0);
  assert.equal(sends, 0);
  assert.deepEqual(reopened.snapshot().posts, []);

  const archived = reopened.getSeries("batch");
  await reopened.upsertSeries({ ...archived, status: "planned", enabled: true, nextEpisode: 1 });
  assert.equal(reopened.getSeries("batch").discoveredRelease, undefined);
});
