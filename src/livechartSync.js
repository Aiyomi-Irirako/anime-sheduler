import { DateTime } from "luxon";
import { fetchLiveChartEpisodes } from "./livechart.js";
import {
  mergeLanguageTracks,
  normalizeLanguageTracks,
  normalizePreferredScheduleLanguage
} from "./languages.js";
import { getNextRelease, getNextLanguageRelease, isUnpostedFinalMainRelease, isUnpostedFinalLanguageRelease,
  shouldDeleteFinishedSeries } from "./schedule.js";
import { scheduleDateFields } from "./livechartCatalog.js";
import { normalizeDailyTime } from "./utils.js";
import { planLateDubNotices } from "./lateDub.js";
import { planReleaseCompletionNotices } from "./releaseCompletion.js";
import { reconcileLiveChartServices } from "./livechartServices.js";
import { describeLiveChartReleases, liveChartCheckSource } from "./livechartDiagnostics.js";

const WEEKDAY_KEYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const controllers = new WeakMap();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isLiveChartLink(value) {
  return typeof value === "string" && value.includes("livechart.me/anime/");
}

function parseLiveTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp === Number.MAX_SAFE_INTEGER) return null;
  return timestamp;
}

export function prepareLiveLanguageTracks(liveTracks = [], settings = {}) {
  const zone = settings.timeZone || "Europe/Berlin";
  return (Array.isArray(liveTracks) ? liveTracks : []).map((track) => {
    const timestamp = parseLiveTimestamp(track.releaseTimestamp);
    if (timestamp === null) return Object.hasOwn(track, 'schedulePrecision') ? { ...track, ...scheduleDateFields({
      timestamp: Number.MAX_SAFE_INTEGER, partialDate: track.releaseDate
    }, zone) } : track;

    const releaseAt = DateTime.fromMillis(timestamp * 1000, { zone: "utc" }).setZone(zone);
    if (!releaseAt.isValid) return track;

    return {
      ...track,
      nextDate: track.nextDate || releaseAt.toISODate(),
      releaseTime: track.releaseTime || releaseAt.toFormat("HH:mm"),
      releaseDay: WEEKDAY_KEYS[releaseAt.weekday - 1] || ""
    };
  });
}

export function prepareLiveMainSchedule(live = {}, settings = {}) {
  if (live.mainEpisodeUnknown) return scheduleDateFields(null);
  const timestamp = parseLiveTimestamp(live.mainReleaseTimestamp);
  if (timestamp === null) return live.mainScheduleKnown ? scheduleDateFields({
    timestamp: Number.MAX_SAFE_INTEGER, partialDate: live.mainReleaseDate
  }, settings.timeZone || 'Europe/Berlin') : {};

  const zone = settings.timeZone || "Europe/Berlin";
  const releaseAt = DateTime.fromMillis(timestamp * 1000, { zone: "utc" }).setZone(zone);
  if (!releaseAt.isValid) return {};

  return {
    nextDate: releaseAt.toISODate(),
    releaseTime: releaseAt.toFormat("HH:mm"),
    releaseDay: WEEKDAY_KEYS[releaseAt.weekday - 1] || ""
  };
}

function valueChanged(left, right) {
  return JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);
}

function comparableLanguageTracks(tracks = []) {
  return normalizeLanguageTracks(tracks).map(({ source, updatedAt, ...track }) => track);
}

function awaitingAnUndatedRelease(series) {
  const isUndated = (release) =>
    !release.nextDate && !release.releaseDay && !release.releaseTime &&
    !release.lastPostedKey && !release.lastPostedAt &&
    (!Number.isFinite(release.nextEpisode) || release.nextEpisode === 1);
  return series.enabled && series.scheduleMode !== "manual" && ["planned", "unknown"].includes(series.status) &&
    !series.discoveredRelease && !series.lateDubNotices?.length && !series.releaseCompletionNotices?.length &&
    isUndated(series) && !(series.languageTracks || []).some((track) => track.enabled && !isUndated(track));
}

function hasChanged(series, patch) {
  const keys = [
    "service",
    "status",
    "enabled",
    "nextEpisode",
    "episodeBatchSize",
    "episodeCount",
    "weekly",
    "dubNextEpisode",
    "dubbed",
    "imageUrl",
    "languageTracks",
    "releaseDay",
    "releaseTime",
    "nextDate",
    "discoveredRelease",
    "lateDubNotices",
    "releaseCompletionNotices"
  ];

  return keys.some((key) => {
    if (key === "languageTracks") {
      return valueChanged(comparableLanguageTracks(series[key]), comparableLanguageTracks(patch[key]));
    }
    return valueChanged(series[key], patch[key]);
  });
}

export async function syncOneSeriesFromLiveChart(store, series, options = {}) {
  if (series.scheduleMode === "manual") return { changed: false, live: {}, skipped: true };
  const settings = store.getSettings();
  const now = options.now || DateTime.now();
  const preferredScheduleLanguage = normalizePreferredScheduleLanguage(series.liveChartImportLanguage || settings.preferredScheduleLanguage);
  const recoverRecentBatch = preferredScheduleLanguage === "de" && awaitingAnUndatedRelease(series);
  const source = liveChartCheckSource(series, settings);
  const recordCheck = async (result) => {
    try {
      await store.recordLiveChartCheck?.(series.id, { source, attemptedAt: now.toISO(), ...result });
    } catch (error) {
      console.warn("Could not save LiveChart check result:", error.message);
    }
  };

  let fetched;
  try {
    fetched = await (options.fetchEpisodes || fetchLiveChartEpisodes)(series.scheduleLink, {
      preferredLanguageCodes: preferredScheduleLanguage ? [preferredScheduleLanguage] : [],
      timeZone: settings.timeZone,
      requirePreferredLanguage: series.liveChartLanguageStrict,
      enabledLanguageCodes: series.liveChartImportLanguage ? [series.liveChartImportLanguage] : settings.enabledLanguageCodes || [],
      pendingLanguageTracks: series.languageTracks || [],
      ...(recoverRecentBatch ? { recoverRecentBatch: true } : {}),
      nowTimestamp: Math.floor(now.toSeconds())
    });
  } catch (error) {
    await recordCheck({ error: error?.message || "The LiveChart request failed." });
    throw error;
  }
  // A user can switch to manual scheduling while this request is in flight.
  // Keep their newly saved schedule instead of writing the older snapshot back.
  const current = store.getSeries(series.id);
  if (!current) return { changed: false, live: {}, skipped: true, updated: null };
  if (current?.scheduleMode === "manual") return { changed: false, live: {}, skipped: true, updated: current };
  const episodeCount = Number.isFinite(fetched.episodeCount) ? fetched.episodeCount
    : fetched.episodeCountKnown === true ? null : series.episodeCount;
  const live = { ...fetched, unscheduledLanguageTracks: (fetched.unscheduledLanguageTracks || []).filter(incoming => {
    const track = (series.languageTracks || []).find(item => item.code === incoming.code);
    // "Released" may replace a finale just before its scheduled announcement.
    // A missing/expired schedule is not evidence that a paused dub has finished.
    return !(track && (fetched.finishedLanguageCodes || []).includes(track.code) &&
      isUnpostedFinalLanguageRelease({ ...series, episodeCount }, track,
        getNextLanguageRelease({ ...series, episodeCount }, track, settings, now), settings, now));
  }) };
  const overwriteSchedule = Boolean(options.overwriteSchedule);
  const sourceMainSchedule = prepareLiveMainSchedule(live, settings);
  const liveMainSchedule = overwriteSchedule ? live.mainUnavailable
    ? { nextDate: '', releaseDay: '', releaseTime: '' } : sourceMainSchedule : {};
  const liveLanguageTracks = prepareLiveLanguageTracks([...(live.languageTracks || []), ...(live.unscheduledLanguageTracks || [])]
    .filter((track) => !series.liveChartImportLanguage || track.code === series.liveChartImportLanguage), settings);
  const verifiedBatchLanguages = new Set(liveLanguageTracks
    .filter((track) => Number.isFinite(track.verifiedBatchEpisodeCount)).map((track) => track.code));
  const finishedLanguageCodes = new Set(live.finishedLanguageCodes || []);
  const languageTracks = mergeLanguageTracks(
    series.languageTracks || [],
    liveLanguageTracks,
    series.liveChartImportLanguage ? [series.liveChartImportLanguage] : settings.enabledLanguageCodes || []
  ).map((track) => {
    if (!finishedLanguageCodes.has(track.code)) {
      return overwriteSchedule && verifiedBatchLanguages.has(track.code) ? { ...track, weekly: false } : track;
    }
    const previous = (series.languageTracks || []).find((item) => item.code === track.code);
    // A confirmed Released row ends this language version. Keep only a known,
    // unposted finale that is still inside its normal announcement window.
    const pendingFinal = previous && isUnpostedFinalLanguageRelease(
      { ...series, episodeCount }, previous,
      getNextLanguageRelease({ ...series, episodeCount }, previous, settings, now), settings, now
    );
    return pendingFinal ? track : { ...track, enabled: false, nextEpisode: null,
      episodeBatchSize: 1, nextDate: "", releaseDay: "", releaseTime: "" };
  });
  // A newly listed premiere can arrive after the original version finished.
  // Keep its known episode pending, without inventing a next date or rhythm.
  const sourceNotices = current.discoveredRelease ? [] : planLateDubNotices({ ...series,
    enabled: series.enabled || series.status === "finished", languageTracks },
  { ...live, languageTracks: liveLanguageTracks, previousLanguageTracks: current.languageTracks }, settings, now);
  for (const notice of sourceNotices) {
    if (notice.kind !== "release" || notice.notifiedAt ||
        (series.lateDubNotices || []).some((item) => item.languageCode === notice.languageCode)) continue;
    const index = languageTracks.findIndex((track) => track.code === notice.languageCode);
    if (index !== -1 && Number.isFinite(languageTracks[index].nextEpisode)) continue;
    const placeholder = { ...(index === -1 ? {} : languageTracks[index]),
      code: notice.languageCode, enabled: true, available: true,
      nextEpisode: notice.episode, episodeBatchSize: notice.episodeEnd - notice.episode + 1,
      nextDate: "", releaseDay: "", releaseTime: "", source: "livechart" };
    if (index === -1) languageTracks.push(placeholder);
    else languageTracks[index] = placeholder;
  }
  const pendingFinal = live.mainFinished && isUnpostedFinalMainRelease(
    { ...series, episodeCount },
    getNextRelease({ ...series, episodeCount }, settings, now),
    settings,
    now
  );
  const mainFinished = live.mainFinished && !pendingFinal;
  const nextEpisode = live.mainUnavailable || live.mainEpisodeUnknown ? null : Number.isFinite(live.nextEpisode) ? live.nextEpisode : mainFinished ? null : series.nextEpisode;
  const episodeBatchSize =
    overwriteSchedule && Number.isFinite(live.nextEpisode)
      ? live.episodeBatchSize
      : live.episodeBatchSize > 1
        ? live.episodeBatchSize
        : series.episodeBatchSize;
  const hasMainEpisode = Number.isFinite(nextEpisode);
  const hasLanguageEpisode = languageTracks.some((track) => track.enabled && Number.isFinite(track.nextEpisode));
  const recoveredBatch = recoverRecentBatch && fetched.discoveredRelease &&
    current.scheduleLink === series.scheduleLink && preferredScheduleLanguage === normalizePreferredScheduleLanguage(
      current.liveChartImportLanguage || store.getSettings().preferredScheduleLanguage) &&
    awaitingAnUndatedRelease(current) && !hasMainEpisode && !hasLanguageEpisode && !live.mainEpisodeUnknown &&
    (mainFinished || (live.mainUnavailable && fetched.discoveredRelease.dub && finishedLanguageCodes.has("de")))
    ? fetched.discoveredRelease : null;
  const completedAfterSync = (recoveredBatch || mainFinished || series.status === "finished") && !hasMainEpisode && !hasLanguageEpisode;
  const reactivated = series.status === "finished" && !series.enabled && (hasMainEpisode || hasLanguageEpisode);
  const sourceMainKnown = !live.mainUnavailable && !live.mainEpisodeUnknown &&
    Number.isFinite(live.nextEpisode) && live.nextEpisode > 0;
  const mainTimestamp = parseLiveTimestamp(live.mainReleaseTimestamp);
  // A later source episode proves this release has started. The first episode
  // remains planned until its actual source time, even after an early reminder.
  const sourceMainStarted = sourceMainKnown && (live.nextEpisode > 1 ||
    (mainTimestamp !== null && mainTimestamp <= now.toSeconds()));
  const status = mainFinished || recoveredBatch ? "finished"
    : reactivated && hasMainEpisode ? sourceMainStarted ? "airing" : "planned"
    : sourceMainKnown && ["planned", "unknown"].includes(series.status)
      ? sourceMainStarted ? "airing" : "planned"
      : series.status;
  const patch = {
    ...series,
    service: overwriteSchedule ? reconcileLiveChartServices(current, live) || current.service
      : current.service || live.service,
    preferredService: current.preferredService,
    streamingServiceId: current.streamingServiceId,
    status,
    enabled: completedAfterSync ? false : reactivated ? true : series.enabled,
    nextEpisode,
    episodeBatchSize,
    episodeCount,
    weekly: recoveredBatch || (overwriteSchedule && Number.isFinite(live.verifiedMainBatchEpisodeCount)) ? false : series.weekly,
    releaseDay: liveMainSchedule.releaseDay ?? series.releaseDay,
    releaseTime: liveMainSchedule.releaseTime ?? series.releaseTime,
    nextDate: recoveredBatch || (mainFinished && overwriteSchedule) ? "" : liveMainSchedule.nextDate ?? series.nextDate,
    finishedAt: recoveredBatch?.at || current.finishedAt,
    discoveredRelease: recoveredBatch || current.discoveredRelease,
    imageUrl: overwriteSchedule && live.imageUrl ? live.imageUrl : series.imageUrl || live.imageUrl,
    languageTracks,
    lateDubNotices: current.lateDubNotices,
    releaseCompletionNotices: current.releaseCompletionNotices,
    completionAcknowledged: current.completionAcknowledged,
    completionAcknowledgedAt: current.completionAcknowledgedAt,
    completionNotificationCycleAt: current.completionNotificationCycleAt,
    completionNotifiedAt: current.completionNotifiedAt,
    completionNotifiedChannelIds: current.completionNotifiedChannelIds,
    lastLiveChartCheckedAt: now.toISO()
  };
  if (!recoveredBatch && !current.discoveredRelease) {
    patch.lateDubNotices = planLateDubNotices(patch,
      { ...live, languageTracks: liveLanguageTracks, previousLanguageTracks: current.languageTracks }, settings, now);
    patch.releaseCompletionNotices = planReleaseCompletionNotices(
      current, patch, live.finishedLanguageCodes || [], settings, now
    );
  }

  const changed = hasChanged(series, patch);
  let updated;
  if (changed) {
    updated = await store.upsertSeries(patch, {
      now,
      source: options.source || (overwriteSchedule ? "pre-post-livechart-sync" : "livechart-sync")
    });
  }
  const releases = describeLiveChartReleases(
    live, sourceMainSchedule, prepareLiveLanguageTracks(live.languageTracks, settings),
    current.languageTracks || [], languageTracks
  );
  await recordCheck({ releases });
  return changed ? { changed, live, updated } : { changed, live };
}

export async function syncAllLiveChart(store, options = {}) {
  const delayMs = options.delayMs ?? 6500;
  const overwriteSchedule = options.overwriteSchedule ?? true;
  const settings = store.getSettings();
  const seriesList = store
    .listSeries()
    .filter((series) => series.scheduleMode !== "manual" && isLiveChartLink(series.scheduleLink) && (series.enabled || series.status === "finished"));

  const result = {
    checked: 0,
    updated: 0,
    deleted: 0,
    failed: 0,
    rateLimited: false,
    changes: [],
    deletions: [],
    errors: []
  };
  const failedIds = new Set();
  const report = (title = '') => options.onProgress?.({
    checked: result.checked, total: seriesList.length, updated: result.updated,
    deleted: result.deleted, failed: result.failed, currentTitle: title
  });
  report();

  for (const series of seriesList) {
    report(series.title);
    result.checked += 1;
    try {
      const current = store.getSeries(series.id);
      if (!current) continue;

      const before = {
        nextEpisode: current.nextEpisode,
        episodeBatchSize: current.episodeBatchSize,
        episodeCount: current.episodeCount,
        status: current.status,
        enabled: current.enabled,
        dubNextEpisode: current.dubNextEpisode,
        dubbed: current.dubbed,
        languageTracks: current.languageTracks || []
      };
      const synced = await syncOneSeriesFromLiveChart(store, current, {
        overwriteSchedule,
        source: options.source || "livechart-sync",
        now: options.now,
        fetchEpisodes: options.fetchEpisodes
      });

      if (synced.changed) {
        result.updated += 1;
        result.changes.push({
          id: current.id,
          title: current.title,
          before,
          after: {
            nextEpisode: synced.updated.nextEpisode,
            episodeBatchSize: synced.updated.episodeBatchSize,
            episodeCount: synced.updated.episodeCount,
            releaseDay: synced.updated.releaseDay,
            releaseTime: synced.updated.releaseTime,
            nextDate: synced.updated.nextDate,
            status: synced.updated.status,
            enabled: synced.updated.enabled,
            dubNextEpisode: synced.updated.dubNextEpisode,
            dubbed: synced.updated.dubbed,
            imageUrl: synced.updated.imageUrl,
            languageTracks: synced.updated.languageTracks || []
          }
        });
      }

    } catch (error) {
      failedIds.add(series.id);
      result.failed += 1;
      result.errors.push({
        id: series.id,
        title: series.title,
        message: error.message
      });
      if ([403, 429].includes(error.status)) {
        result.rateLimited = true;
        break;
      }
    } finally {
      report();
    }

    if (delayMs > 0) await sleep(delayMs);
  }

  if (!result.rateLimited) {
    for (const entry of [...store.listSeries()]) {
      // An acknowledgment can be cleared while an earlier deletion is being saved.
      const series = store.getSeries(entry.id);
      if (!series) continue;
      if (failedIds.has(series.id)) continue;
      if (!shouldDeleteFinishedSeries(series, settings, options.now)) continue;

      await store.deleteSeries(series.id, { source: "livechart-cleanup" });
      result.deleted += 1;
      result.deletions.push({
        id: series.id,
        title: series.title,
        episodeCount: series.episodeCount,
        episodeCountUpdatedAt: series.episodeCountUpdatedAt
      });
      report();
    }
  }

  const summary = `${result.checked} checked, ${result.updated} updated, ${result.deleted} deleted, ${result.failed} failed${
    result.rateLimited ? ", rate-limited" : ""
  }`;
  await store.markLiveChartSync({ summary });
  return { ...result, summary };
}

export function createLiveChartSyncController(store, {
  syncAll = syncAllLiveChart, syncOne = syncOneSeriesFromLiveChart, now = () => DateTime.now()
} = {}) {
  let job = { running: false, seriesId: '', progress: '', error: '', checked: 0, total: 0,
    updated: 0, deleted: 0, failed: 0, startedAt: '', finishedAt: '' };
  let task = null;
  return {
    start({ seriesId = '', patch } = {}) {
      if (job.running) throw new Error('A LiveChart sync is already running.');
      const series = seriesId ? store.getSeries(seriesId) : null;
      if (seriesId && !series) throw new Error('Series not found.');
      job = { running: true, seriesId, progress: series ? `Syncing ${series.title}` : 'Starting LiveChart sync',
        error: '', checked: 0, total: series ? 1 : 0, updated: 0, deleted: 0, failed: 0,
        startedAt: now().toISO(), finishedAt: '' };
      // Reserve the shared job before awaiting saves or HTTP, then let the web request finish.
      task = Promise.resolve().then(async () => {
        if (seriesId) {
          const current = store.getSeries(seriesId);
          if (!current) throw new Error('Series not found.');
          const saved = patch ? await store.upsertSeries({ ...current, ...patch }) : current;
          const result = await syncOne(store, saved, { overwriteSchedule: true, source: 'livechart-sync', now: now() });
          job.checked = 1;
          job.updated = result.changed ? 1 : 0;
          const feedback = result.skipped && saved.scheduleMode === 'manual' ? 'Manual schedule kept'
            : result.live?.mainUnavailable ? 'No matching subtitle schedule found for the selected language'
            : result.live?.mainEpisodeUnknown ? 'LiveChart has not specified the next episode yet'
            : result.changed ? 'LiveChart updated' : 'No changes found';
          job.progress = `${saved.title}: ${feedback}`;
          return result;
        }
        const result = await syncAll(store, { onProgress: (progress) => {
          Object.assign(job, progress);
          job.progress = `Syncing ${progress.checked}/${progress.total}${progress.currentTitle ? `: ${progress.currentTitle}` : ''}`;
        } });
        job.progress = `LiveChart sync: ${result.summary}`;
        job.error = (result.errors || []).slice(0, 3).map((error) => `${error.title}: ${error.message}`).join(' | ');
        return result;
      }).catch((error) => {
        job.error = error.message;
        job.failed += 1;
        job.progress = 'LiveChart sync failed';
        return null;
      }).finally(() => {
        job.running = false;
        job.finishedAt = now().toISO();
      });
      return task;
    },
    wait: () => task,
    status: () => ({ ...job })
  };
}

export function getLiveChartSyncController(store) {
  if (!controllers.has(store)) controllers.set(store, createLiveChartSyncController(store));
  return controllers.get(store);
}

export function shouldRunDailyLiveChartSync(settings, base = DateTime.now()) {
  if (!settings.liveChartSyncEnabled) return false;

  const zone = settings.timeZone || "Europe/Berlin";
  const now = base.setZone(zone);
  const [hour, minute] = normalizeDailyTime(settings.liveChartSyncTime, settings.liveChartSyncHour, 5).split(":").map(Number);
  if (now.hour * 60 + now.minute < hour * 60 + minute) return false;

  if (!settings.lastLiveChartSyncAt) return true;

  const last = DateTime.fromISO(settings.lastLiveChartSyncAt, { zone });
  if (!last.isValid) return true;
  return last.toISODate() !== now.toISODate();
}

export function startLiveChartDailySync(store, { controller = getLiveChartSyncController(store), now = () => DateTime.now() } = {}) {

  const runIfDue = async () => {
    if (controller.status().running) return;
    if (!shouldRunDailyLiveChartSync(store.getSettings(), now())) return;

    try {
      const result = await controller.start();
      console.log(`LiveChart daily sync: ${result?.summary || controller.status().error}`);
    } catch (error) {
      console.error(`LiveChart daily sync failed: ${error.stack || error.message}`);
    }
  };

  const timer = setInterval(runIfDue, 60 * 1000);
  runIfDue();
  return timer;
}
