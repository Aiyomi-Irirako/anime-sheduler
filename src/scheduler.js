import { DateTime } from "luxon";
import {
  advanceLanguageAfterPost,
  advanceAfterPost,
  getNextLanguageRelease,
  getNextRelease,
  getCompletionNotificationCycleDate,
  getCompletionDigestCycleDate,
  getReleasePostDateTime,
  isSeriesComplete,
  isUnpostedFinalMainRelease,
  releasePostKey,
  shouldPostRelease,
  shouldNotifyCompletion
} from "./schedule.js";
import { buildAnnouncement, buildCompletionAnnouncement, buildCompletionDigestAnnouncement, buildLateDubAnnouncement, buildReleaseCompletionAnnouncement, releaseMentionRoleIds } from "./discordBot.js";
import { enabledLanguageTracks, languageLabel, normalizeEnabledLanguageCodes } from "./languages.js";
import { isLiveChartLink, syncOneSeriesFromLiveChart } from "./livechartSync.js";
import { cleanString } from "./utils.js";
import { automaticPostsEnabled } from "./discordPosting.js";

function releaseDedupeKey(series, release, settings) {
  const releaseAt = getReleasePostDateTime(release, settings);
  if (!releaseAt) return "";

  const source = cleanString(series.scheduleLink || series.title).toLowerCase().replace(/\/+$/, "");
  const kind = release.kind === "language" ? `language:${release.languageCode}` : "main";
  const episodeEnd = Number.isFinite(release.episodeEnd) && release.episodeEnd > release.episode ? `-${release.episodeEnd}` : "";
  const episode = Number.isFinite(release.episode) ? `${release.episode}${episodeEnd}` : "next";
  return `${source}:${kind}:${episode}:${releaseAt.toISO()}`;
}

function releaseGroupKey(release, settings) {
  const releaseAt = getReleasePostDateTime(release, settings);
  if (!releaseAt) return "";

  const timeKind = release.missingTime ? "missing-time" : "release-time";
  return `${timeKind}:${releaseAt.toISO()}`;
}

function buildAnnouncementRelease(group) {
  const releases = group.map(({ release }) => release);
  if (releases.length === 1) return releases[0];

  const primary = releases.find((release) => release.kind !== "language") || releases[0];
  return {
    ...primary,
    kind: "combined",
    releases
  };
}

function collectDueGroups(series, settings, now, postedReleaseKeys) {
  const releases = [
    { release: getNextRelease(series, settings, now), track: null },
    ...enabledLanguageTracks(series).map((track) => ({
      release: getNextLanguageRelease(series, track, settings, now),
      track
    }))
  ];

  const dueGroups = new Map();

  for (const { release, track } of releases) {
    if (!shouldPostRelease(release, settings, now)) continue;

    const postKey = releasePostKey(series, release, settings);
    if (!postKey) continue;
    if (release.kind === "language" && track?.lastPostedKey === postKey) continue;
    if (release.kind !== "language" && series.lastPostedKey === postKey) continue;
    const dedupeKey = releaseDedupeKey(series, release, settings);
    if (dedupeKey && postedReleaseKeys.has(dedupeKey)) continue;

    const releaseAt = getReleasePostDateTime(release, settings);
    const groupKey = releaseGroupKey(release, settings);
    if (!groupKey || !releaseAt) continue;

    if (!dueGroups.has(groupKey)) dueGroups.set(groupKey, []);
    dueGroups.get(groupKey).push({ release, track, postKey, dedupeKey, releaseAt });
  }

  return [...dueGroups.values()].sort((a, b) => a[0].releaseAt.toMillis() - b[0].releaseAt.toMillis());
}

function releaseEndEpisode(release) {
  if (Number.isFinite(release?.episodeEnd)) return release.episodeEnd;
  return Number.isFinite(release?.episode) ? release.episode : null;
}

function postedMainEpisodeRange(series) {
  const match = cleanString(series?.lastPostedKey).match(/:main:(\d+)(?:-(\d+))?:/);
  if (!match) return null;

  const start = Number.parseInt(match[1], 10);
  const end = Number.parseInt(match[2] || match[1], 10);
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : null;
}

function mainReleaseAlreadyCompleted(series, release) {
  if (!Number.isFinite(release?.episode)) return true;
  if (Number.isFinite(series?.episodeCount) && release.episode > series.episodeCount) return true;

  const posted = postedMainEpisodeRange(series);
  const releaseEnd = releaseEndEpisode(release);
  return Boolean(posted && Number.isFinite(releaseEnd) && release.episode >= posted.start && releaseEnd <= posted.end);
}

function getComparableReleaseAfterSync(series, release, settings, now) {
  if (release.kind === "language") {
    const track = enabledLanguageTracks(series).find((item) => item.code === release.languageCode);
    return track ? getNextLanguageRelease(series, track, settings, now) : null;
  }

  return getNextRelease(series, settings, now);
}

function releaseRolledForwardAfterSync(series, release, settings, now, live = {}) {
  if (release.kind === 'language' && ((live.unscheduledLanguageTracks || []).some(track => track.code === release.languageCode) ||
      (live.languageTracks || []).some(track => track.code === release.languageCode && !Number.isFinite(track.nextEpisode)))) return false;
  if (release.kind !== 'language' && (live.mainUnavailable || live.mainEpisodeUnknown)) return false;
  const postedEnd = releaseEndEpisode(release);
  if (!Number.isFinite(postedEnd)) return false;
  if (release.kind !== "language" && live.preferredReleaseFinished &&
      !isUnpostedFinalMainRelease(series, release, settings, now)) return false;
  if (release.kind !== "language" && live.mainFinished && mainReleaseAlreadyCompleted(series, release)) return false;

  const nextRelease = getComparableReleaseAfterSync(series, release, settings, now);
  if (nextRelease && Number.isFinite(nextRelease.episode)) {
    return nextRelease.episode > postedEnd && !shouldPostRelease(nextRelease, settings, now);
  }

  // LiveChart can advance the episode before publishing its next date. Preserve
  // the already due release without inventing a schedule for the new episode.
  if (!nextRelease && series.enabled) {
    const nextEpisode = release.kind === "language"
      ? enabledLanguageTracks(series).find((track) => track.code === release.languageCode)?.nextEpisode
      : series.status !== "finished" ? series.nextEpisode : null;
    if (Number.isFinite(nextEpisode)) return nextEpisode > postedEnd;
  }

  if (release.kind === "language") {
    const track = (series.languageTracks || []).find((item) => item.code === release.languageCode);
    return !Number.isFinite(track?.nextEpisode) && Number.isFinite(series.episodeCount) && series.episodeCount >= postedEnd;
  }

  return !Number.isFinite(series.nextEpisode) && Number.isFinite(series.episodeCount) && series.episodeCount >= postedEnd;
}

function collectRolledForwardGroups(initialGroups, series, settings, now, live = {}) {
  return initialGroups
    .map((group) => group.filter((item) => releaseRolledForwardAfterSync(series, item.release, settings, now, live)))
    .filter((group) => group.length);
}

function mergeDueGroups(groups, settings) {
  const byKey = new Map();

  for (const group of groups) {
    for (const item of group) {
      const key = releaseGroupKey(item.release, settings);
      if (!key) continue;
      if (!byKey.has(key)) byKey.set(key, []);

      const target = byKey.get(key);
      if (target.some((existing) => existing.postKey === item.postKey)) continue;
      target.push(item);
    }
  }

  return [...byKey.values()].sort((a, b) => a[0].releaseAt.toMillis() - b[0].releaseAt.toMillis());
}

function alreadyAdvancedPastRelease(series, release) {
  const postedEnd = releaseEndEpisode(release);
  if (!Number.isFinite(postedEnd)) return false;

  if (release.kind === "language") {
    const track = (series.languageTracks || []).find((item) => item.code === release.languageCode);
    return Number.isFinite(track?.nextEpisode) && track.nextEpisode > postedEnd;
  }

  return Number.isFinite(series.nextEpisode) && series.nextEpisode > postedEnd;
}

function markPostedWithoutAdvancing(series, release, postKey, now) {
  if (release.kind === "language") {
    return {
      ...series,
      languageTracks: (series.languageTracks || []).map((track) =>
        track.code === release.languageCode
          ? {
              ...track,
              lastPostedKey: postKey,
              lastPostedAt: now.toISO()
            }
          : track
      ),
      updatedAt: now.toISO()
    };
  }

  return {
    ...series,
    lastPostedKey: postKey,
    lastPostedAt: now.toISO(),
    updatedAt: now.toISO()
  };
}

async function refreshLiveChartSeriesBeforePost(store, series, now, syncSeries = syncOneSeriesFromLiveChart) {
  if (!isLiveChartLink(series.scheduleLink) || series.scheduleMode === "manual") return { series, refreshed: false };

  const current = store.getSeries(series.id);
  if (!current) return { series: null, refreshed: false };

  try {
    const synced = await syncSeries(store, current, { overwriteSchedule: true, now });
    return {
      series: synced.updated || store.getSeries(current.id) || current,
      refreshed: true,
      changed: synced.changed,
      live: synced.live || {}
    };
  } catch (error) {
    console.warn(`Pre-post LiveChart sync failed for "${current.title}": ${error.stack || error.message}`);
    return { series: null, refreshed: true, failed: true };
  }
}

export async function checkDueAnnouncements(store, discord, options = {}) {
  if (!discord.enabled || !discord.ready) return { posted: 0, skipped: 0, reason: "discord_not_ready" };

  const data = store.snapshot();
  const settings = data.settings;
  if (!automaticPostsEnabled(settings)) return { posted: 0, skipped: 0, reason: "automatic_posts_disabled" };
  const now = (options.now || DateTime.now()).setZone(settings.timeZone || "Europe/Berlin");
  const postedReleaseKeys = new Set();
  let posted = 0;
  let skipped = 0;

  for (const initialSeries of data.series) {
    if (!automaticPostsEnabled(store.getSettings?.() || settings)) return { posted, skipped, reason: "automatic_posts_disabled" };
    let series = initialSeries;
    let sortedGroups = collectDueGroups(series, settings, now, postedReleaseKeys);
    if (!sortedGroups.length) continue;

    const refreshed = await refreshLiveChartSeriesBeforePost(store, series, now, options.syncSeries);
    if (!refreshed.series) {
      skipped += sortedGroups.length;
      continue;
    }

    if (refreshed.refreshed) {
      series = refreshed.series;
      const refreshedGroups = collectDueGroups(series, settings, now, postedReleaseKeys);
      const rolledForwardGroups = series.scheduleMode === "manual" ? []
        : collectRolledForwardGroups(sortedGroups, series, settings, now, refreshed.live);
      sortedGroups = mergeDueGroups([...refreshedGroups, ...rolledForwardGroups], settings);
      if (!sortedGroups.length) continue;
    }

    for (const group of sortedGroups) {
      // Settings can change while the pre-post LiveChart request is in flight.
      if (!automaticPostsEnabled(store.getSettings?.() || settings)) return { posted, skipped, reason: "automatic_posts_disabled" };
      const announcementRelease = buildAnnouncementRelease(group);
      const message = buildAnnouncement(series, announcementRelease, settings);
      await discord.post(message, undefined, { mentionRoleIds: releaseMentionRoleIds(announcementRelease, settings) });
      for (const item of group) {
        if (item.dedupeKey) postedReleaseKeys.add(item.dedupeKey);
      }

      const current = store.getSeries(series.id);
      if (!current) continue;

      let advanced = current;
      for (const item of group) {
        advanced =
          alreadyAdvancedPastRelease(advanced, item.release)
            ? markPostedWithoutAdvancing(advanced, item.release, item.postKey, now)
            : item.release.kind === "language"
            ? advanceLanguageAfterPost(advanced, item.release, item.postKey, now)
            : advanceAfterPost(
                {
                  ...advanced,
                  lastPostedKey: item.postKey,
                  lastPostedAt: now.toISO()
                },
                item.release
              );
      }

      await store.replaceSeries(current.id, advanced, { source: "scheduler-post" });
      const languageReleases = group.filter((item) => item.release.kind === "language");
      const mainRelease = group.find((item) => item.release.kind !== "language");
      await store.addPostLog({
        type: group.length > 1 ? "auto-combined" : group[0].release.kind === "language" ? "auto-language" : "auto",
        seriesId: current.id,
        title: current.title,
        languageCode: languageReleases.map((item) => item.release.languageCode).filter(Boolean).join(","),
        languageLabel: languageReleases.map((item) => item.release.languageLabel).filter(Boolean).join(", "),
        episode: (mainRelease || group[0]).release.episode,
        releaseAt: group[0].releaseAt.toISO(),
        message
      });
      posted += 1;
    }
  }

  const late = await checkLateDubAnnouncements(store, discord, { now });
  const completed = await checkReleaseCompletionAnnouncements(store, discord, { now });
  return { posted: posted + late.posted + completed.posted, skipped: skipped + late.failed + completed.failed,
    ...(completed.reason || late.reason ? { reason: completed.reason || late.reason } : {}) };
}

export async function checkReleaseCompletionAnnouncements(store, discord, options = {}) {
  if (!discord.enabled || !discord.ready) return { posted: 0, failed: 0, reason: "discord_not_ready" };
  const settings = store.getSettings?.() || store.snapshot().settings;
  if (!automaticPostsEnabled(settings)) return { posted: 0, failed: 0, reason: "automatic_posts_disabled" };
  const now = options.now || DateTime.now();
  let posted = 0;
  let failed = 0;
  for (const entry of [...(store.listSeries?.() || store.snapshot().series)]) {
    for (const saved of entry.releaseCompletionNotices || []) {
      const currentSettings = store.getSettings?.() || settings;
      if (!automaticPostsEnabled(currentSettings)) return { posted, failed, reason: "automatic_posts_disabled" };
      const series = store.getSeries(entry.id);
      const notice = series?.releaseCompletionNotices?.find(item => item.key === saved.key);
      if (!series || !notice || notice.notifiedAt || series.completionAcknowledged || series.discoveredRelease ||
          (!series.enabled && !isSeriesComplete(series))) continue;
      const track = series.languageTracks?.find(item => item.code === notice.languageCode);
      if (!track || Number.isFinite(track.nextEpisode)) continue;
      if (series.liveChartImportLanguage && series.liveChartImportLanguage !== notice.languageCode) continue;
      // A queued catch-up can outlive a reopened schedule and its normal post.
      // Suppress it only if that post covers the whole missing range; a later
      // single finale must not hide earlier missing episodes. Finish partial deliveries.
      const postedRange = cleanString(track.lastPostedKey).match(/:language:[^:]+:(\d+)(?:-(\d+))?:/);
      if (!notice.sentChannelIds.length && postedRange && Number.isFinite(notice.episodeStart) &&
          Number(postedRange[1]) <= notice.episodeStart &&
          Number(postedRange[2] || postedRange[1]) >= notice.episodeEnd) continue;
      const detectedAt = DateTime.fromISO(notice.detectedAt);
      if (!detectedAt.isValid || now < detectedAt) continue;
      const message = buildReleaseCompletionAnnouncement(series, notice, currentSettings, now);
      let result;
      try {
        result = await discord.post(message, undefined, { excludeChannelIds: notice.sentChannelIds });
      } catch (error) {
        console.warn(`Release completion catch-up failed for "${series.title}": ${error.message}`);
        failed += 1;
        continue;
      }
      const allSent = !result.failed.length;
      if (result.sent.length) posted += 1;
      if (!allSent) failed += 1;
      const current = store.getSeries(series.id);
      const currentNotice = current?.releaseCompletionNotices?.find(item => item.key === notice.key);
      if (!currentNotice || JSON.stringify(currentNotice) !== JSON.stringify(notice)) continue;
      await store.replaceSeries(current.id, { ...current,
        releaseCompletionNotices: current.releaseCompletionNotices.map(item => item.key === notice.key ? {
          ...item, notifiedAt: allSent ? now.toISO() : "",
          sentChannelIds: [...new Set([...item.sentChannelIds, ...result.sent.map(sent => sent.channelId)])]
        } : item)
      }, { source: "scheduler-release-completed" });
      if (result.sent.length) await store.addPostLog({ type: "auto-release-completion-catchup",
        seriesId: current.id, title: current.title, languageCode: notice.languageCode,
        episode: notice.episodeStart, episodeEnd: notice.episodeEnd, detectedAt: notice.detectedAt,
        channelIds: result.sent.map(sent => sent.channelId), message });
    }
  }
  return { posted, failed };
}

export async function checkLateDubAnnouncements(store, discord, options = {}) {
  if (!discord.enabled || !discord.ready) return { posted: 0, failed: 0, reason: "discord_not_ready" };
  const initialSettings = store.getSettings?.() || store.snapshot().settings;
  if (!automaticPostsEnabled(initialSettings)) return { posted: 0, failed: 0, reason: "automatic_posts_disabled" };
  const now = options.now || DateTime.now();
  let posted = 0;
  let failed = 0;

  for (const entry of [...(store.listSeries?.() || store.snapshot().series)]) {
    const keys = (entry.lateDubNotices || []).filter((notice) => !notice.notifiedAt && !notice.suppressed).map((notice) => notice.key);
    for (const key of keys) {
      const settings = store.getSettings?.() || initialSettings;
      if (!automaticPostsEnabled(settings)) return { posted, failed, reason: "automatic_posts_disabled" };
      const series = store.getSeries(entry.id);
      const notice = series?.lateDubNotices?.find((item) => item.key === key);
      if (!series?.enabled || !notice || notice.notifiedAt || notice.suppressed) continue;
      const detectedAt = DateTime.fromISO(notice.detectedAt);
      if (!detectedAt.isValid || now < detectedAt) continue;
      const track = (series.languageTracks || []).find((item) => item.code === notice.languageCode);
      if (track ? !track.enabled || track.available === false
        : !normalizeEnabledLanguageCodes(settings.enabledLanguageCodes).includes(notice.languageCode)) continue;
      if (series.liveChartImportLanguage && series.liveChartImportLanguage !== notice.languageCode) continue;
      // A regular release already announced this dub. Do not add a redundant
      // introduction, but finish any catch-up delivery that had partly succeeded.
      if ((track?.lastPostedKey || track?.lastPostedAt) && !notice.sentChannelIds.length) continue;

      const message = buildLateDubAnnouncement(series, notice, settings, now);
      let result;
      try {
        result = await discord.post(message, undefined, { excludeChannelIds: notice.sentChannelIds });
      } catch (error) {
        failed += 1;
        console.warn(`Late dub announcement failed for "${series.title}": ${error.message}`);
        continue;
      }
      const allSent = !result.failed.length;
      if (result.sent.length) posted += 1;
      if (!allSent) failed += 1;
      const current = store.getSeries(series.id);
      const currentNotice = current?.lateDubNotices?.find((item) => item.key === key);
      if (!currentNotice || currentNotice.notifiedAt ||
          JSON.stringify(currentNotice) !== JSON.stringify(notice)) continue;
      await store.replaceSeries(current.id, {
        ...current,
        lateDubNotices: current.lateDubNotices.map((item) => item.key === key ? {
          ...item,
          notifiedAt: allSent ? now.toISO() : "",
          sentChannelIds: [...new Set([...item.sentChannelIds, ...result.sent.map((sent) => sent.channelId)])]
        } : item)
      }, { source: "scheduler-late-dub" });
      if (result.sent.length) {
        await store.addPostLog({
          type: "auto-late-dub",
          seriesId: current.id,
          title: current.title,
          languageCode: notice.languageCode,
          languageLabel: languageLabel(notice.languageCode),
          episode: notice.kind === "release" ? notice.episode : null,
          releaseAt: notice.releaseAt || "",
          nextEpisode: notice.nextEpisode,
          detectedAt: notice.detectedAt,
          channelIds: result.sent.map((sent) => sent.channelId),
          message
        });
      }
    }
  }
  return { posted, failed };
}

export async function checkCompletionAnnouncements(store, discord, options = {}) {
  if (!discord.enabled || !discord.ready) return { posted: 0, failed: 0, reason: "discord_not_ready" };

  const { settings, series: entries } = store.snapshot();
  if (!automaticPostsEnabled(settings)) return { posted: 0, failed: 0, reason: "automatic_posts_disabled" };
  const now = (options.now || DateTime.now()).setZone(settings.timeZone || "Europe/Berlin");
  let posted = 0;
  let failed = 0;

  for (const entry of entries) {
    if (!automaticPostsEnabled(store.getSettings?.() || settings)) return { posted, failed, reason: "automatic_posts_disabled" };
    const series = store.getSeries(entry.id);
    if (!series || !shouldNotifyCompletion(series, settings, now)) continue;

    const notificationDate = getCompletionNotificationCycleDate(series, settings, now);
    if (!notificationDate) continue;
    const cycleAt = notificationDate.toISO();
    // These receipts belong to the initial notice, including legacy partial sends.
    const previousChannelIds = series.completionNotifiedChannelIds || [];
    const message = buildCompletionAnnouncement(series, settings, now);
    let result;
    try {
      result = await discord.post(message, undefined, { excludeChannelIds: previousChannelIds });
    } catch (error) {
      failed += 1;
      console.warn(`Completion announcement failed for "${series.title}": ${error.message}`);
      continue;
    }

    const current = store.getSeries(series.id);
    if (!current || current.finishedAt !== series.finishedAt || current.completionAcknowledged || !isSeriesComplete(current) ||
        cleanString(current.completionNotificationCycleAt) !== cleanString(series.completionNotificationCycleAt) ||
        cleanString(current.completionNotifiedAt) !== cleanString(series.completionNotifiedAt)) continue;
    const allSent = !result.failed.length;
    const channelIds = [...new Set([
      ...previousChannelIds,
      ...result.sent.map((item) => item.channelId)
    ])];
    await store.replaceSeries(current.id, {
      ...current,
      completionNotificationCycleAt: cycleAt,
      completionNotifiedAt: allSent ? now.toISO() : current.completionNotifiedAt,
      completionNotifiedChannelIds: channelIds
    }, { source: "scheduler-completion" });

    if (result.sent.length) {
      await store.addPostLog({
        type: "auto-completed",
        seriesId: current.id,
        title: current.title,
        episodeCount: current.episodeCount,
        finishedAt: current.finishedAt,
        notificationAt: cycleAt,
        channelIds: result.sent.map((item) => item.channelId),
        message
      });
      posted += 1;
    }
    if (!allSent) failed += 1;
  }

  const digest = await checkCompletionDigestAnnouncements(store, discord, { now });
  return { posted: posted + digest.posted, failed: failed + digest.failed, ...(digest.reason ? { reason: digest.reason } : {}) };
}

export async function checkCompletionDigestAnnouncements(store, discord, options = {}) {
  if (!discord.enabled || !discord.ready) return { posted: 0, failed: 0, reason: "discord_not_ready" };
  const settings = store.getSettings();
  if (!automaticPostsEnabled(settings)) return { posted: 0, failed: 0, reason: "automatic_posts_disabled" };

  const now = (options.now || DateTime.now()).setZone(settings.timeZone || "Europe/Berlin");
  const cycle = getCompletionDigestCycleDate(settings, now);
  if (!cycle) return { posted: 0, failed: 0 };
  const progress = store.getCompletionDigest();
  const previousCycle = DateTime.fromISO(progress.cycleAt, { zone: settings.timeZone || "Europe/Berlin" });
  const sameCycle = previousCycle.isValid && previousCycle.toMillis() === cycle.toMillis();
  // A changed schedule must not replay a week that predates the saved round.
  if ((previousCycle.isValid && previousCycle > cycle) || (sameCycle && progress.completedAt)) return { posted: 0, failed: 0 };

  const entries = store.listSeries().filter((series) => {
    if (!isSeriesComplete(series) || series.completionAcknowledged || series.discoveredRelease) return false;
    const notifiedAt = DateTime.fromISO(cleanString(series.completionNotifiedAt), { zone: settings.timeZone || "Europe/Berlin" });
    // The first notice gets its own post. Only earlier notices enter this round.
    return notifiedAt.isValid && notifiedAt < cycle;
  }).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const cycleAt = cycle.toISO();
  if (!entries.length) {
    // Close empty rounds too, so reopening an entry waits for the next scheduled post.
    await store.updateCompletionDigest({ cycleAt, sentChannelIds: [], completedAt: now.toISO() });
    return { posted: 0, failed: 0 };
  }

  const previousChannelIds = sameCycle ? progress.sentChannelIds : [];
  const message = buildCompletionDigestAnnouncement(entries, settings, now);
  let result;
  try {
    result = await discord.post(message, undefined, { excludeChannelIds: previousChannelIds });
  } catch (error) {
    console.warn(`Completion digest failed: ${error.message}`);
    return { posted: 0, failed: 1 };
  }
  const allSent = !result.failed.length;
  const current = store.getCompletionDigest();
  if (current.cycleAt !== progress.cycleAt || current.completedAt !== progress.completedAt ||
      JSON.stringify(current.sentChannelIds) !== JSON.stringify(progress.sentChannelIds)) {
    // A restore or another round completed while this send was in flight.
    return { posted: result.sent.length ? 1 : 0, failed: allSent ? 0 : 1 };
  }
  await store.updateCompletionDigest({
    cycleAt,
    sentChannelIds: [...new Set([...previousChannelIds, ...result.sent.map((item) => item.channelId)])],
    completedAt: allSent ? now.toISO() : ""
  });
  if (result.sent.length) {
    await store.addPostLog({
      type: "auto-completion-digest",
      seriesIds: entries.map((series) => series.id),
      title: `Open completions (${entries.length})`,
      notificationAt: cycleAt,
      channelIds: result.sent.map((item) => item.channelId),
      message
    });
  }
  return { posted: result.sent.length ? 1 : 0, failed: allSent ? 0 : 1 };
}

export function startScheduler(store, discord) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await checkCompletionAnnouncements(store, discord);
      if (result.posted) console.log(`Scheduler posted ${result.posted} completion announcement(s).`);
    } catch (error) {
      console.error(`Completion scheduler error: ${error.stack || error.message}`);
    }
    try {
      const result = await checkDueAnnouncements(store, discord);
      if (result.posted) console.log(`Scheduler posted ${result.posted} announcement(s).`);
      if (Number(result.skipped) > 0) {
        console.log(`Scheduler skipped ${result.skipped} announcement group(s) after failed LiveChart refresh.`);
      }
    } catch (error) {
      console.error(`Scheduler error: ${error.stack || error.message}`);
    } finally {
      running = false;
    }
  };

  const intervalSeconds = Math.max(30, store.getSettings().schedulerIntervalSeconds || 60);
  const timer = setInterval(run, intervalSeconds * 1000);
  run();
  return timer;
}
