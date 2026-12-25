import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { DEFAULT_TIME_ZONE, MAX_EPISODE_BATCH_SIZE } from "./constants.js";
import { parseSeriesCsv } from "./csvImport.js";
import {
  cleanString,
  createId,
  normalizeDate,
  normalizeDailyTime,
  normalizeEpisodeBatchSize,
  normalizeHttpUrl,
  normalizeTime,
  parseBoolean,
  parseInteger
} from "./utils.js";
import { isSeriesComplete, normalizeReleaseDay } from "./schedule.js";
import {
  normalizeEnabledLanguageCodes,
  normalizeLanguageTracks,
  normalizePreferredScheduleLanguage
} from "./languages.js";
import { normalizePreferredService, normalizeServiceList } from "./services.js";
import { normalizeDiscoverySeason, normalizeDiscoveryState } from "./livechartDiscovery.js";
import { findDuplicateSeries, seriesIdentity } from "./seriesIdentity.js";
import { normalizeLateDubNotices, planLateDubNotices } from "./lateDub.js";
import { normalizeReleaseCompletionNotices } from "./releaseCompletion.js";
import { liveChartCheckSource, normalizeLiveChartCheck } from "./livechartDiagnostics.js";

function normalizeDiscordChannelIds(value) {
  const raw = Array.isArray(value) ? value : value ? [value] : [];
  const seen = new Set();
  const ids = [];

  for (const item of raw) {
    const id = cleanString(item);
    if (!/^\d{10,30}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  return ids;
}

function normalizeDiscordRoleIds(value) {
  return normalizeDiscordChannelIds(value);
}

function normalizeCompletionDigest(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const cycleAt = cleanString(source.cycleAt);
  const completedAt = cleanString(source.completedAt);
  return {
    cycleAt: DateTime.fromISO(cycleAt).isValid ? cycleAt : "",
    sentChannelIds: normalizeDiscordChannelIds(source.sentChannelIds),
    completedAt: DateTime.fromISO(completedAt).isValid ? completedAt : ""
  };
}

const DEFAULT_DATA = {
  settings: {
    timeZone: process.env.TIME_ZONE || DEFAULT_TIME_ZONE,
    discordChannelId: process.env.DISCORD_CHANNEL_ID || "",
    discordChannelIds: normalizeDiscordChannelIds(process.env.DISCORD_CHANNEL_ID),
    discordReleaseRoleIds: normalizeDiscordRoleIds(process.env.DISCORD_RELEASE_ROLE_ID),
    discordLanguageRoleIds: normalizeDiscordRoleIds(process.env.DISCORD_LANGUAGE_ROLE_ID),
    discordMissingTimeRoleIds: normalizeDiscordRoleIds(process.env.DISCORD_MISSING_TIME_ROLE_ID),
    reminderMinutes: Number.parseInt(process.env.REMINDER_MINUTES || "0", 10),
    lookaheadDays: 14,
    schedulerIntervalSeconds: 60,
    automaticDiscordPostsEnabled: true,
    summaryLimit: 12,
    missingTimePostTime: normalizeTime(process.env.MISSING_TIME_POST_TIME) || "18:00",
    completionDigestDay: "sunday",
    completionDigestTime: "18:00",
    liveChartSyncEnabled: true,
    liveChartSyncHour: 5,
    liveChartSyncTime: "05:00",
    liveChartDiscoveryEnabled: true,
    liveChartDiscoveryHour: 6,
    liveChartDiscoveryTime: "06:00",
    liveChartDiscoverySeason: "auto",
    preferredScheduleLanguage: "de",
    enabledLanguageCodes: ["de"],
    lastLiveChartSyncAt: "",
    lastLiveChartSyncSummary: ""
  },
  series: [],
  posts: [],
  completionDigest: normalizeCompletionDigest(),
  liveChartDiscovery: normalizeDiscoveryState(),
  liveChartChecks: {},
  changeLog: []
};

const CHANGELOG_RETENTION_DAYS = 7;

const CHANGELOG_FIELD_LABELS = [
  ["title", "Title"],
  ["service", "Services"],
  ["preferredService", "Preferred service"],
  ["streamingServiceId", "Streaming service ID"],
  ["premiereDate", "Premiere date"],
  ["releaseDay", "Release day"],
  ["releaseTime", "Release time"],
  ["rawRelease", "Raw release"],
  ["nextDate", "Next date"],
  ["nextEpisode", "Next episode"],
  ["episodeBatchSize", "Episodes this release"],
  ["episodeCount", "Total episodes"],
  ["scheduleLink", "LiveChart link"],
  ["scheduleMode", "Schedule source"],
  ["imageUrl", "Image URL"],
  ["malId", "MAL ID"],
  ["tvdbId", "TVDB ID"],
  ["tmdbId", "TMDB ID"],
  ["serviceExt", "Service details"],
  ["note", "Note"],
  ["changelog", "Changelog note"],
  ["status", "Status"],
  ["enabled", "Enabled"],
  ["weekly", "Continue weekly"],
  ["finishedAt", "Finished at"],
  ["completionAcknowledged", "Completion handled"],
  ["completionAcknowledgedAt", "Completion handled at"]
];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function changelogCutoff(base = DateTime.now()) {
  return base.minus({ days: CHANGELOG_RETENTION_DAYS });
}

function pruneChangeLog(entries = [], base = DateTime.now()) {
  const cutoff = changelogCutoff(base);
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => {
      const createdAt = DateTime.fromISO(cleanString(entry?.createdAt));
      return createdAt.isValid && createdAt >= cutoff;
    })
    .sort((a, b) => cleanString(b.createdAt).localeCompare(cleanString(a.createdAt)));
}

function normalizeChangeLogEntry(entry = {}) {
  return {
    id: cleanString(entry.id) || createId("change"),
    createdAt: cleanString(entry.createdAt) || DateTime.now().toISO(),
    source: cleanString(entry.source) || "manual",
    action: cleanString(entry.action) || "updated",
    seriesId: cleanString(entry.seriesId),
    title: cleanString(entry.title),
    changes: (Array.isArray(entry.changes) ? entry.changes : [])
      .filter((change) => cleanString(change.field) !== "languageTracks")
      .map((change) => ({
        field: cleanString(change.field),
        label: cleanString(change.label || change.field),
        before: cleanString(change.before),
        after: cleanString(change.after)
      }))
      .filter((change) => change.field || change.label)
  };
}

function changeValue(field, value) {
  if (value === undefined || value === null || value === "") return "-";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "-";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function languageTrackMaps(beforeTracks = [], afterTracks = []) {
  const before = new Map(normalizeLanguageTracks(beforeTracks).map((track) => [track.code, track]));
  const after = new Map(normalizeLanguageTracks(afterTracks).map((track) => [track.code, track]));
  const codes = [...new Set([...before.keys(), ...after.keys()])];
  return { before, after, codes };
}

function isMeaningfulLanguageTrack(track) {
  if (!track) return false;
  return (
    track.enabled ||
    Number.isFinite(track.nextEpisode) ||
    normalizeEpisodeBatchSize(track.episodeBatchSize) > 1 ||
    Boolean(track.releaseDay || track.releaseTime || track.nextDate)
  );
}

function buildLanguageTrackChanges(beforeTracks = [], afterTracks = []) {
  const { before, after, codes } = languageTrackMaps(beforeTracks, afterTracks);
  const fields = [
    ["enabled", "enabled"],
    ["nextEpisode", "next episode"],
    ["episodeBatchSize", "episodes this release"],
    ["releaseDay", "release day"],
    ["releaseTime", "time"],
    ["nextDate", "next date"]
  ];
  const changes = [];

  for (const code of codes) {
    const beforeTrack = before.get(code);
    const afterTrack = after.get(code);
    if (!isMeaningfulLanguageTrack(beforeTrack) && !isMeaningfulLanguageTrack(afterTrack)) continue;

    const label = afterTrack?.label || beforeTrack?.label || code.toUpperCase();
    for (const [field, suffix] of fields) {
      if (
        field === "episodeBatchSize" &&
        normalizeEpisodeBatchSize(beforeTrack?.episodeBatchSize) === normalizeEpisodeBatchSize(afterTrack?.episodeBatchSize)
      ) {
        continue;
      }
      const beforeValue = changeValue(field, beforeTrack?.[field]);
      const afterValue = changeValue(field, afterTrack?.[field]);
      if (beforeValue === afterValue) continue;
      if (field === "episodeBatchSize" && beforeValue === "1" && afterValue === "1") continue;

      changes.push({
        field: `language:${code}:${field}`,
        label: `${label} ${suffix}`,
        before: beforeValue,
        after: afterValue
      });
    }
  }

  return changes;
}

function buildSeriesChanges(before, after) {
  const changes = CHANGELOG_FIELD_LABELS.map(([field, label]) => {
    const beforeValue = changeValue(field, before?.[field]);
    const afterValue = changeValue(field, after?.[field]);
    if (beforeValue === afterValue) return null;
    return {
      field,
      label,
      before: beforeValue,
      after: afterValue
    };
  }).filter(Boolean);

  return [...changes, ...buildLanguageTrackChanges(before?.languageTracks, after?.languageTracks)];
}

function normalizeStoreData(input = {}) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const settingsSource = source.settings && typeof source.settings === "object" && !Array.isArray(source.settings) ? source.settings : {};
  const data = {
    ...clone(DEFAULT_DATA),
    ...source
  };

  data.settings = { ...clone(DEFAULT_DATA.settings), ...settingsSource };
  data.settings.discordChannelIds = normalizeDiscordChannelIds(
    data.settings.discordChannelIds?.length
      ? data.settings.discordChannelIds
      : data.settings.discordChannelId || process.env.DISCORD_CHANNEL_ID
  );
  data.settings.discordChannelId = data.settings.discordChannelIds[0] || data.settings.discordChannelId || "";
  data.settings.discordReleaseRoleIds = normalizeDiscordRoleIds(
    data.settings.discordReleaseRoleIds?.length
      ? data.settings.discordReleaseRoleIds
      : data.settings.discordReleaseRoleId || process.env.DISCORD_RELEASE_ROLE_ID
  );
  data.settings.discordLanguageRoleIds = normalizeDiscordRoleIds(
    data.settings.discordLanguageRoleIds?.length
      ? data.settings.discordLanguageRoleIds
      : data.settings.discordLanguageRoleId || process.env.DISCORD_LANGUAGE_ROLE_ID
  );
  data.settings.discordMissingTimeRoleIds = normalizeDiscordRoleIds(
    data.settings.discordMissingTimeRoleIds?.length
      ? data.settings.discordMissingTimeRoleIds
      : data.settings.discordMissingTimeRoleId || process.env.DISCORD_MISSING_TIME_ROLE_ID
  );
  data.settings.enabledLanguageCodes = normalizeEnabledLanguageCodes(data.settings.enabledLanguageCodes);
  data.settings.automaticDiscordPostsEnabled = parseBoolean(data.settings.automaticDiscordPostsEnabled);
  data.settings.completionDigestDay = normalizeReleaseDay(data.settings.completionDigestDay) || "sunday";
  data.settings.completionDigestTime = normalizeTime(data.settings.completionDigestTime) || "18:00";
  data.settings.preferredScheduleLanguage = Object.prototype.hasOwnProperty.call(
    settingsSource,
    "preferredScheduleLanguage"
  )
    ? normalizePreferredScheduleLanguage(settingsSource.preferredScheduleLanguage)
    : data.settings.enabledLanguageCodes[0] || "";
  data.series = Array.isArray(data.series) ? data.series.map((item) => normalizeSeries(item, item)) : [];
  data.posts = Array.isArray(data.posts) ? data.posts : [];
  data.completionDigest = normalizeCompletionDigest(data.completionDigest);
  data.liveChartDiscovery = normalizeDiscoveryState(data.liveChartDiscovery);
  const checks = data.liveChartChecks || {};
  data.liveChartChecks = Object.fromEntries(data.series
    .filter(({ id }) => Object.hasOwn(checks, id))
    .map(({ id }) => [id, normalizeLiveChartCheck(checks[id])])
    .filter(([, check]) => check));
  data.settings.liveChartDiscoverySeason = normalizeDiscoverySeason(data.settings.liveChartDiscoverySeason);
  data.settings.liveChartDiscoveryEnabled = parseBoolean(data.settings.liveChartDiscoveryEnabled);
  data.settings.liveChartSyncTime = normalizeDailyTime(settingsSource.liveChartSyncTime, settingsSource.liveChartSyncHour, 5);
  data.settings.liveChartDiscoveryTime = normalizeDailyTime(settingsSource.liveChartDiscoveryTime, settingsSource.liveChartDiscoveryHour, 6);
  data.settings.liveChartSyncHour = Number(data.settings.liveChartSyncTime.split(":")[0]);
  data.settings.liveChartDiscoveryHour = Number(data.settings.liveChartDiscoveryTime.split(":")[0]);
  data.changeLog = pruneChangeLog(data.changeLog)
    .map(normalizeChangeLogEntry)
    .filter((entry) => entry.action !== "updated" || entry.changes.length);

  return data;
}

function backupRestoreOverview({ settings, series, posts }) {
  return {
    series: series.length,
    posts: posts.length,
    discordChannelIds: normalizeDiscordChannelIds(settings.discordChannelIds.length
      ? settings.discordChannelIds : settings.discordChannelId || process.env.DISCORD_CHANNEL_ID),
    discordReleaseRoleIds: normalizeDiscordRoleIds(settings.discordReleaseRoleIds.length
      ? settings.discordReleaseRoleIds : settings.discordReleaseRoleId),
    discordLanguageRoleIds: normalizeDiscordRoleIds(settings.discordLanguageRoleIds.length
      ? settings.discordLanguageRoleIds : settings.discordLanguageRoleId),
    discordMissingTimeRoleIds: normalizeDiscordRoleIds(settings.discordMissingTimeRoleIds.length
      ? settings.discordMissingTimeRoleIds : settings.discordMissingTimeRoleId),
    automaticDiscordPostsEnabled: settings.automaticDiscordPostsEnabled,
    timeZone: settings.timeZone,
    liveChartSyncEnabled: Boolean(settings.liveChartSyncEnabled),
    liveChartSyncTime: settings.liveChartSyncTime,
    liveChartDiscoveryEnabled: settings.liveChartDiscoveryEnabled,
    liveChartDiscoveryTime: settings.liveChartDiscoveryTime
  };
}

function normalizeDiscoveredRelease(input) {
  const timestamp = cleanString(input?.at);
  if (!/T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp)) return null;
  const at = DateTime.fromISO(timestamp, { setZone: true });
  const episodeCount = input?.episodeCount;
  const service = normalizeServiceList(input?.service);
  const scheduleId = cleanString(input?.scheduleId);
  const subtitle = input?.subtitle === true;
  const dub = input?.dub === true;
  if (!at.isValid || !Number.isInteger(episodeCount) || episodeCount < 1 ||
      episodeCount > MAX_EPISODE_BATCH_SIZE || !service || !/^[1-9]\d*$/.test(scheduleId) ||
      (!subtitle && !dub)) return null;
  return { at: at.toUTC().toISO(), episodeCount, service, subtitle, dub, scheduleId };
}

export function normalizeSeries(input, existing = {}) {
  const now = DateTime.now().toISO();
  const nextEpisode = parseInteger(input.nextEpisode);
  const episodeBatchSize =
    input.episodeBatchSize === undefined && existing.episodeBatchSize !== undefined
      ? normalizeEpisodeBatchSize(existing.episodeBatchSize)
      : normalizeEpisodeBatchSize(input.episodeBatchSize);
  const episodeCount = parseInteger(input.episodeCount);
  const existingEpisodeCount = parseInteger(existing.episodeCount);
  const existingEpisodeCountUpdatedAt = cleanString(input.episodeCountUpdatedAt || existing.episodeCountUpdatedAt);
  const episodeCountUpdatedAt =
    episodeCount !== null && episodeCount !== existingEpisodeCount
      ? now
      : episodeCount !== null
        ? existingEpisodeCountUpdatedAt || now
        : "";
  const service = normalizeServiceList(input.service);
  const preferredService = normalizePreferredService(
    input.preferredService === undefined ? existing.preferredService : input.preferredService,
    service
  );
  const dubNextEpisode =
    input.dubNextEpisode === undefined && existing.dubNextEpisode !== undefined
      ? parseInteger(existing.dubNextEpisode)
      : parseInteger(input.dubNextEpisode);
  const existingTracks = Array.isArray(existing.languageTracks) ? existing.languageTracks : [];
  const inputTracks = Array.isArray(input.languageTracks) ? input.languageTracks : existingTracks;
  const hasGermanTrack = inputTracks.some((track) => cleanString(track.code).toLowerCase().replaceAll("_", "-") === "de");
  const legacyGermanEnabled =
    input.dubbed === undefined && existing.dubbed !== undefined ? parseBoolean(existing.dubbed) : parseBoolean(input.dubbed);
  const legacyGermanTrack =
    !hasGermanTrack && (legacyGermanEnabled || dubNextEpisode !== null)
      ? {
          code: "de",
          label: "German",
          enabled: legacyGermanEnabled,
          available: true,
          nextEpisode: dubNextEpisode,
          source: "legacy"
        }
      : null;
  const languageTracks = normalizeLanguageTracks(
    legacyGermanTrack ? [...inputTracks, legacyGermanTrack] : inputTracks,
    existingTracks
  );
  const germanTrack = languageTracks.find((track) => track.code === "de");

  const normalized = {
    id: existing.id || input.id || createId(input.title),
    title: cleanString(input.title),
    service,
    preferredService,
    streamingServiceId: cleanString(
      input.streamingServiceId === undefined ? existing.streamingServiceId : input.streamingServiceId
    ),
    premiereDate: normalizeDate(input.premiereDate),
    releaseDay: normalizeReleaseDay(input.releaseDay),
    releaseTime: normalizeTime(input.releaseTime),
    rawRelease: cleanString(input.rawRelease),
    nextDate: normalizeDate(input.nextDate),
    nextEpisode,
    episodeBatchSize,
    episodeCount,
    scheduleLink: cleanString(input.scheduleLink),
    scheduleMode: (input.scheduleMode ?? existing.scheduleMode) === "manual" ? "manual" : "livechart",
    imageUrl: normalizeHttpUrl(input.imageUrl),
    malId: cleanString(input.malId),
    tvdbId: cleanString(input.tvdbId),
    tmdbId: cleanString(input.tmdbId),
    languageTracks,
    dubbed: Boolean(germanTrack?.enabled),
    dubNextEpisode: germanTrack?.nextEpisode ?? null,
    serviceExt: cleanString(input.serviceExt),
    note: cleanString(input.note),
    changelog: cleanString(input.changelog),
    status: cleanString(input.status) || "unknown",
    enabled: input.enabled === undefined ? true : parseBoolean(input.enabled),
    weekly: input.weekly === undefined ? true : parseBoolean(input.weekly),
    lastPostedKey: cleanString(input.lastPostedKey || existing.lastPostedKey),
    lastPostedAt: cleanString(input.lastPostedAt || existing.lastPostedAt),
    episodeCountUpdatedAt,
    finishedAt: cleanString(input.finishedAt || existing.finishedAt),
    completionAcknowledged: parseBoolean(input.completionAcknowledged ?? existing.completionAcknowledged),
    completionAcknowledgedAt: cleanString(input.completionAcknowledgedAt ?? existing.completionAcknowledgedAt),
    completionNotificationCycleAt: cleanString(input.completionNotificationCycleAt ?? existing.completionNotificationCycleAt),
    completionNotifiedAt: cleanString(input.completionNotifiedAt ?? existing.completionNotifiedAt),
    completionNotifiedChannelIds: normalizeDiscordChannelIds(
      input.completionNotifiedChannelIds ?? existing.completionNotifiedChannelIds
    ),
    lateDubNotices: normalizeLateDubNotices(input.lateDubNotices ?? existing.lateDubNotices),
    releaseCompletionNotices: normalizeReleaseCompletionNotices(input.releaseCompletionNotices ?? existing.releaseCompletionNotices),
    lastLiveChartCheckedAt: cleanString(input.lastLiveChartCheckedAt || existing.lastLiveChartCheckedAt),
    liveChartLanguageStrict: parseBoolean(input.liveChartLanguageStrict ?? existing.liveChartLanguageStrict),
    liveChartImportLanguage: normalizePreferredScheduleLanguage(input.liveChartImportLanguage ?? existing.liveChartImportLanguage),
    createdAt: existing.createdAt || input.createdAt || now,
    updatedAt: now
  };

  normalized.finishedAt = isSeriesComplete(normalized) ? normalized.finishedAt || now : "";
  const sourceChanged = existing.discoveredRelease &&
    seriesIdentity(existing).liveChartId !== seriesIdentity(normalized).liveChartId;
  const discoveredRelease = normalized.finishedAt && !sourceChanged &&
    normalizeDiscoveredRelease(input.discoveredRelease ?? existing.discoveredRelease);
  if (discoveredRelease) normalized.discoveredRelease = discoveredRelease;
  const completionChanged = existing.id && normalized.finishedAt !== cleanString(existing.finishedAt);
  if (!normalized.finishedAt || completionChanged) {
    normalized.completionAcknowledged = false;
    normalized.completionAcknowledgedAt = "";
    normalized.completionNotificationCycleAt = "";
    normalized.completionNotifiedAt = "";
    normalized.completionNotifiedChannelIds = [];
  } else {
    normalized.completionAcknowledgedAt = normalized.completionAcknowledged
      ? cleanString(existing.completionAcknowledged ? existing.completionAcknowledgedAt : "") || normalized.completionAcknowledgedAt || now
      : "";
  }
  return normalized;
}

function mergeImportedSeries(existing, incoming, options = {}) {
  const overwriteSchedule = Boolean(options.overwriteSchedule);
  const schedulePatch = overwriteSchedule
    ? {
        releaseDay: incoming.releaseDay,
        releaseTime: incoming.releaseTime,
        nextEpisode: incoming.nextEpisode,
        episodeBatchSize: incoming.episodeBatchSize,
        episodeCount: incoming.episodeCount,
        dubNextEpisode: incoming.dubNextEpisode,
        status: incoming.status,
        enabled: incoming.enabled,
        weekly: incoming.weekly
      }
    : {};

  return normalizeSeries(
    {
      ...existing,
      title: incoming.title || existing.title,
      service: incoming.service || existing.service,
      preferredService: incoming.preferredService || existing.preferredService,
      premiereDate: incoming.premiereDate || existing.premiereDate,
      rawRelease: incoming.rawRelease || existing.rawRelease,
      scheduleLink: incoming.scheduleLink || existing.scheduleLink,
      imageUrl: incoming.imageUrl || existing.imageUrl,
      malId: incoming.malId || existing.malId,
      tvdbId: incoming.tvdbId || existing.tvdbId,
      tmdbId: incoming.tmdbId || existing.tmdbId,
      dubbed: incoming.dubbed,
      serviceExt: incoming.serviceExt || existing.serviceExt,
      note: incoming.note || existing.note,
      changelog: incoming.changelog || existing.changelog,
      ...schedulePatch
    },
    existing
  );
}

export class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = null;
    this.saveQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      this.data = normalizeStoreData(JSON.parse(raw));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      this.data = clone(DEFAULT_DATA);
      await this.save();
    }
  }

  snapshot() {
    this.pruneChangeLog();
    return clone(this.data);
  }

  pruneChangeLog() {
    this.data.changeLog = pruneChangeLog(this.data.changeLog)
      .map(normalizeChangeLogEntry)
      .filter((entry) => entry.action !== "updated" || entry.changes.length);
  }

  recordSeriesChange(action, source, before, after) {
    const series = after || before;
    if (!series) return false;

    const changes = action === "updated" ? buildSeriesChanges(before, after) : [];
    if (action === "updated" && !changes.length) return false;

    this.data.changeLog.unshift(
      normalizeChangeLogEntry({
        id: createId("change"),
        createdAt: DateTime.now().toISO(),
        source,
        action,
        seriesId: series.id,
        title: series.title,
        changes
      })
    );
    this.pruneChangeLog();
    return true;
  }

  async save() {
    this.pruneChangeLog();
    const serialized = JSON.stringify(this.data, null, 2);
    const operation = this.saveQueue.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, serialized, "utf8");
      await fs.rename(tmp, this.filePath);
    });
    this.saveQueue = operation.catch(() => {});
    await operation;
  }

  getDiscovery() {
    return clone(this.data.liveChartDiscovery);
  }

  async updateDiscovery(patch) {
    this.data.liveChartDiscovery = normalizeDiscoveryState({ ...this.data.liveChartDiscovery, ...patch });
    await this.save();
  }

  getSettings() {
    return this.data.settings;
  }

  getCompletionDigest() {
    return clone(this.data.completionDigest);
  }

  async updateCompletionDigest(patch = {}) {
    const current = this.data.completionDigest;
    this.data.completionDigest = normalizeCompletionDigest({
      cycleAt: patch.cycleAt ?? current.cycleAt,
      sentChannelIds: patch.sentChannelIds ?? current.sentChannelIds,
      completedAt: patch.completedAt ?? current.completedAt
    });
    await this.save();
  }

  async updateSettings(patch) {
    const discordChannelIds = normalizeDiscordChannelIds(patch.discordChannelIds);
    const liveChartSyncTime = normalizeTime(patch.liveChartSyncTime) ||
      (patch.liveChartSyncHour === undefined ? this.data.settings.liveChartSyncTime : normalizeDailyTime(null, patch.liveChartSyncHour, 5));
    const liveChartDiscoveryTime = normalizeTime(patch.liveChartDiscoveryTime) ||
      (patch.liveChartDiscoveryHour === undefined ? this.data.settings.liveChartDiscoveryTime : normalizeDailyTime(null, patch.liveChartDiscoveryHour, 6));
    this.data.settings = {
      ...this.data.settings,
      timeZone: cleanString(patch.timeZone) || this.data.settings.timeZone,
      discordChannelIds,
      discordChannelId: discordChannelIds[0] || "",
      discordReleaseRoleIds: normalizeDiscordRoleIds(patch.discordReleaseRoleIds),
      discordLanguageRoleIds: normalizeDiscordRoleIds(patch.discordLanguageRoleIds),
      discordMissingTimeRoleIds: normalizeDiscordRoleIds(patch.discordMissingTimeRoleIds),
      reminderMinutes: Math.max(0, parseInteger(patch.reminderMinutes) ?? 0),
      lookaheadDays: Math.max(1, parseInteger(patch.lookaheadDays) ?? 14),
      schedulerIntervalSeconds: Math.max(30, parseInteger(patch.schedulerIntervalSeconds) ?? 60),
      automaticDiscordPostsEnabled: patch.automaticDiscordPostsEnabled === undefined
        ? this.data.settings.automaticDiscordPostsEnabled : parseBoolean(patch.automaticDiscordPostsEnabled),
      summaryLimit: Math.max(1, parseInteger(patch.summaryLimit) ?? 12),
      missingTimePostTime: normalizeTime(patch.missingTimePostTime) || this.data.settings.missingTimePostTime || "18:00",
      completionDigestDay: normalizeReleaseDay(patch.completionDigestDay) || this.data.settings.completionDigestDay || "sunday",
      completionDigestTime: normalizeTime(patch.completionDigestTime) || this.data.settings.completionDigestTime || "18:00",
      liveChartSyncEnabled: parseBoolean(patch.liveChartSyncEnabled),
      liveChartSyncTime,
      liveChartSyncHour: Number(liveChartSyncTime.split(":")[0]),
      liveChartDiscoveryEnabled: patch.liveChartDiscoveryEnabled === undefined
        ? this.data.settings.liveChartDiscoveryEnabled : parseBoolean(patch.liveChartDiscoveryEnabled),
      liveChartDiscoveryTime,
      liveChartDiscoveryHour: Number(liveChartDiscoveryTime.split(":")[0]),
      preferredScheduleLanguage:
        patch.preferredScheduleLanguage === undefined
          ? this.data.settings.preferredScheduleLanguage
          : normalizePreferredScheduleLanguage(patch.preferredScheduleLanguage),
      enabledLanguageCodes: normalizeEnabledLanguageCodes(patch.enabledLanguageCodes)
    };
    await this.save();
  }

  async markLiveChartSync(result) {
    this.data.settings.lastLiveChartSyncAt = DateTime.now().toISO();
    this.data.settings.lastLiveChartSyncSummary = cleanString(result.summary);
    await this.save();
  }

  getLiveChartCheck(series) {
    const check = this.data.liveChartChecks[series.id];
    return check?.source === liveChartCheckSource(series, this.data.settings) ? check : null;
  }

  async recordLiveChartCheck(id, { source, attemptedAt, releases, error }) {
    const series = this.getSeries(id);
    if (!series || series.scheduleMode === "manual" ||
        source !== liveChartCheckSource(series, this.data.settings)) return;
    const previous = this.getLiveChartCheck(series);
    if (previous && DateTime.fromISO(previous.attemptedAt) > DateTime.fromISO(attemptedAt)) return;
    const check = normalizeLiveChartCheck({
      source, attemptedAt, error,
      successfulAt: error ? previous?.successfulAt : attemptedAt,
      releases: error ? previous?.releases : releases
    });
    if (!check) return;
    this.data.liveChartChecks = { ...this.data.liveChartChecks, [id]: check };
    await this.save();
  }

  listSeries() {
    return this.data.series;
  }

  getSeries(id) {
    return this.data.series.find((series) => series.id === id) || null;
  }

  assertUniqueSeries(candidate, existing) {
    // Existing duplicates from older backups remain editable until explicitly cleaned up.
    if (existing && JSON.stringify(seriesIdentity(candidate)) === JSON.stringify(seriesIdentity(existing))) return;
    const duplicate = findDuplicateSeries(this.data.series, candidate, existing?.id);
    if (!duplicate) return;
    const error = new Error(`Series already exists: ${duplicate.title}`);
    error.code = "DUPLICATE_SERIES";
    error.existingSeriesId = duplicate.id;
    throw error;
  }

  async upsertSeries(input, options = {}) {
    const existing = input.id ? this.getSeries(input.id) : null;
    const normalized = normalizeSeries(input, existing || {});
    if (!normalized.title) throw new Error("A series title is required.");
    this.assertUniqueSeries(normalized, existing);
    normalized.lateDubNotices = planLateDubNotices(normalized,
      { languageTracks: normalized.languageTracks, previousLanguageTracks: existing?.languageTracks },
      this.getSettings(), options.now || DateTime.now());
    const source = cleanString(options.source) || "manual";

    if (existing) {
      const index = this.data.series.findIndex((series) => series.id === existing.id);
      this.data.series[index] = normalized;
      this.recordSeriesChange("updated", source, existing, normalized);
    } else {
      this.data.series.push(normalized);
      this.recordSeriesChange("created", source, null, normalized);
    }

    await this.save();
    return normalized;
  }

  async replaceSeries(id, nextSeries, options = {}) {
    const index = this.data.series.findIndex((series) => series.id === id);
    if (index === -1) return null;
    const existing = this.data.series[index];
    const normalized = normalizeSeries(nextSeries, existing);
    this.assertUniqueSeries(normalized, existing);
    this.data.series[index] = normalized;
    this.recordSeriesChange("updated", cleanString(options.source) || "manual", existing, normalized);
    await this.save();
    return this.data.series[index];
  }

  async deleteSeries(id, options = {}) {
    const existing = this.getSeries(id);
    const before = this.data.series.length;
    this.data.series = this.data.series.filter((series) => series.id !== id);
    const deleted = before - this.data.series.length;
    if (deleted) {
      delete this.data.liveChartChecks[id];
      this.recordSeriesChange("deleted", cleanString(options.source) || "manual", existing, null);
      await this.save();
    }
    return deleted;
  }

  async importCsv(csvText, options = {}) {
    const incoming = parseSeriesCsv(csvText);
    let created = 0;
    let updated = 0;
    let skipped = 0;

    for (const series of incoming) {
      const existing = findDuplicateSeries(this.data.series, series);

      if (existing && !options.updateExisting) {
        skipped += 1;
        continue;
      }

      if (existing) {
        const index = this.data.series.findIndex((item) => item.id === existing.id);
        const merged = mergeImportedSeries(existing, series, options);
        this.data.series[index] = merged;
        this.recordSeriesChange("updated", "csv-import", existing, merged);
        updated += 1;
      } else {
        const normalized = normalizeSeries(series);
        this.data.series.push(normalized);
        this.recordSeriesChange("created", "csv-import", null, normalized);
        created += 1;
      }
    }

    await this.save();
    return { total: incoming.length, created, updated, skipped };
  }

  async replaceData(input) {
    this.data = normalizeStoreData(input);
    await this.save();
    return {
      series: this.data.series.length,
      posts: this.data.posts.length
    };
  }

  prepareBackupRestore(input) {
    const data = normalizeStoreData(input);
    return { data, current: backupRestoreOverview(this.data), incoming: backupRestoreOverview(data) };
  }

  #restoreSnapshotPath() {
    return path.join(path.dirname(this.filePath), `.${path.basename(this.filePath)}.before-restore.json`);
  }

  hasRestoreSnapshot() {
    return fs.stat(this.#restoreSnapshotPath()).then((stat) => stat.isFile(), () => false);
  }

  async readRestoreSnapshot() {
    return fs.readFile(this.#restoreSnapshotPath(), "utf8");
  }

  async restoreBackup({ data, current: reviewed }) {
    let writes;
    do {
      writes = this.saveQueue;
      await writes;
    } while (writes !== this.saveQueue);

    const current = backupRestoreOverview(this.data);
    if (JSON.stringify(current) !== JSON.stringify(reviewed)) return { current };

    // Keep the checkpoint and replacement in the same turn so a scheduled write
    // cannot change the current data between capturing it and replacing it.
    const checkpoint = this.#restoreSnapshotPath();
    const operation = `${checkpoint}.${randomUUID()}`;
    const next = `${operation}.incoming.tmp`;
    const previous = `${operation}.outgoing.tmp`;
    const writeOptions = { encoding: "utf8", mode: 0o600, flag: "wx" };
    try {
      writeFileSync(next, JSON.stringify(data, null, 2), writeOptions);
      writeFileSync(previous, JSON.stringify(this.data, null, 2), writeOptions);
      renameSync(previous, checkpoint);
      renameSync(next, this.filePath);
    } catch (error) {
      await Promise.allSettled([fs.rm(next, { force: true }), fs.rm(previous, { force: true })]);
      throw new Error("Could not save the rollback copy or replace the database.", { cause: error });
    }

    this.data = data;
    return { restored: true, series: data.series.length, posts: data.posts.length };
  }

  async addPostLog(entry) {
    this.data.posts.unshift({
      id: createId("post"),
      createdAt: DateTime.now().toISO(),
      ...entry
    });
    this.data.posts = this.data.posts.slice(0, 200);
    await this.save();
  }
}

export function createStore(filePath = path.resolve("data", "db.json")) {
  return new Store(filePath);
}
