import express from "express";
import multer from "multer";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DateTime } from "luxon";
import { buildAnnouncement, buildUpcomingSummary, getChannelIds, releaseMentionRoleIds } from "./discordBot.js";
import { APP_NAME, APP_VERSION, MAX_EPISODE_BATCH_SIZE, STATUS_OPTIONS, WEEKDAYS } from "./constants.js";
import {
  getFinishedDeletionDate,
  getCompletionNotificationDate,
  getNextCompletionDigestDate,
  getNextAnnouncementRelease,
  listUpcoming,
  listUpcomingTodayTomorrow,
  formatReleaseDate,
  formatEpisodeEntries,
  isSeriesComplete
} from "./schedule.js";
import { getLiveChartSyncController } from "./livechartSync.js";
import { cleanString, escapeHtml, parseInteger, toFormBoolean } from "./utils.js";
import {
  LANGUAGE_OPTIONS,
  languageLabel,
  languageShortLabel,
  normalizeEnabledLanguageCodes,
  normalizeLanguageCode,
  normalizeLanguageTracks,
  normalizePreferredScheduleLanguage
} from "./languages.js";
import { normalizePreferredService, pickPreferredService, serviceStyle, splitServiceNames } from "./services.js";
import { getDiscoveryController } from "./livechartDiscovery.js";
import { automaticPostsEnabled, automaticPostsLocked } from "./discordPosting.js";
import { fetchLiveChartTitle } from "./livechart.js";
import { fetchLiveChartSeriesDraft } from "./livechartImport.js";
import { liveChartId } from "./livechartHttp.js";
import { findDuplicateSeries } from "./seriesIdentity.js";
import { createSeriesFormBaseline, mergeSeriesFormInput } from "./seriesForm.js";
import { normalizeSeries } from "./store.js";

const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const BACKUP_REVIEW_TTL_MS = 10 * 60 * 1000;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1
  }
});

function redirectToSettings(res, tab, type, message) {
  res.redirect(`/settings?${type}=${encodeURIComponent(message)}#settings-${encodeURIComponent(tab)}`);
}

function importResultMessage(result) {
  return `Import complete: ${result.created} created, ${result.updated} updated, ${result.skipped} skipped`;
}

function uploadedText(file, label) {
  if (!file?.buffer?.length) throw new Error(`${label} file is missing`);
  return file.buffer.toString("utf8").replace(/^\uFEFF/, "");
}

function backupDataFromJson(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Backup JSON could not be parsed");
  }

  const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
  const data = isObject(parsed?.data) ? parsed.data : parsed;
  if (!isObject(data) || !isObject(data.settings) || !Array.isArray(data.series)
      || data.series.some((series) => !isObject(series) || typeof series.title !== "string" || !cleanString(series.title))
      || (data.posts !== undefined && (!Array.isArray(data.posts) || data.posts.some((post) => !isObject(post))))) {
    throw new Error("Backup JSON does not look like an Anime Sheduler database export");
  }

  return data;
}

function requireBasicAuth(req, res, next) {
  const password = process.env.WEB_PASSWORD;
  if (!password) return next();

  const expectedUser = process.env.WEB_USER || "admin";
  const header = req.headers.authorization || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme !== "Basic" || !encoded) {
    res.setHeader("WWW-Authenticate", `Basic realm="${APP_NAME}"`);
    return res.status(401).send("Authentication required");
  }

  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  const user = decoded.slice(0, separator);
  const givenPassword = decoded.slice(separator + 1);

  if (user !== expectedUser || givenPassword !== password) {
    res.setHeader("WWW-Authenticate", `Basic realm="${APP_NAME}"`);
    return res.status(401).send("Authentication required");
  }

  return next();
}

function messageFromQuery(query) {
  if (query.ok) return `<div class="notice success">${escapeHtml(query.ok)}</div>`;
  if (query.error) return `<div class="notice error">${escapeHtml(query.error)}</div>`;
  return "";
}

function renderPage(title, content) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <script>
    (() => {
      const saved = localStorage.getItem("series-theme") || "light";
      document.documentElement.dataset.theme = saved === "dark" ? "dark" : "light";
    })();
  </script>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <header class="topbar">
    <div class="brand-block">
      <a class="brand" href="/">${escapeHtml(APP_NAME)}</a>
      <span class="app-version">v${escapeHtml(APP_VERSION)}</span>
    </div>
    <nav class="nav-links">
      <a href="/">Dashboard</a>
      <a href="/calendar">Calendar</a>
      <a href="/finished">Finished</a>
      <a href="/completion">Completion</a>
      <a href="/series/new">New Series</a>
      <a href="/settings">Settings</a>
      <a href="/changelog">Changelog</a>
      <a href="/api/upcoming">API</a>
    </nav>
    <button class="theme-toggle" id="themeToggle" type="button" aria-label="Toggle theme">
      <span class="theme-dot"></span>
      <span id="themeLabel">Dark</span>
    </button>
  </header>
  <main class="shell">${content}</main>
  <script>
    (() => {
      const button = document.getElementById("themeToggle");
      const label = document.getElementById("themeLabel");
      const apply = (theme) => {
        document.documentElement.dataset.theme = theme;
        localStorage.setItem("series-theme", theme);
        if (label) label.textContent = theme === "dark" ? "Light" : "Dark";
      };
      apply(document.documentElement.dataset.theme || "light");
      button?.addEventListener("click", () => {
        apply(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
      });
    })();
  </script>
</body>
</html>`;
}

function formatSyncStatus(settings) {
  if (!settings.lastLiveChartSyncAt) return "Not synced yet";
  const date = DateTime.fromISO(settings.lastLiveChartSyncAt, { zone: settings.timeZone || "Europe/Berlin" });
  if (!date.isValid) return "Not synced yet";
  return date.setLocale("en").toFormat("dd LLL yyyy HH:mm");
}

function renderLiveChartSyncStatus(job = {}) {
  if (!job.startedAt) return '';
  return `<div class="livechart-sync-status" data-livechart-sync-status data-running="${Boolean(job.running)}">
    <strong role="status" data-sync-progress>${escapeHtml(job.progress)}</strong>
    <progress data-sync-meter aria-label="LiveChart sync progress" max="${Math.max(1, job.total || 0)}" value="${job.checked || 0}" ${job.running ? '' : 'hidden'}></progress>
    <span class="sync-error" role="alert" data-sync-error ${job.error ? '' : 'hidden'}>${escapeHtml(job.error || '')}</span>
    <a href="" data-sync-reload hidden>Reload updated data</a>
  </div><script src="/livechart-sync.js" defer></script>`;
}

function renderHero(data, discordEnabled) {
  const syncEnabled = data.settings.liveChartSyncEnabled ? "LiveChart auto-sync on" : "LiveChart auto-sync off";
  const discord = discordEnabled ? "Discord connected" : "Discord not connected";

  return `<section class="hero-panel">
    <div>
      <p class="eyebrow">Anime Release Control</p>
      <h1>Release Dashboard</h1>
    </div>
    <div class="hero-meta">
      <span>${escapeHtml(syncEnabled)}</span>
      <span>${escapeHtml(discord)}</span>
      <span>Last sync: ${escapeHtml(formatSyncStatus(data.settings))}</span>
      ${
        data.settings.lastLiveChartSyncSummary
          ? `<span>${escapeHtml(data.settings.lastLiveChartSyncSummary)}</span>`
          : ""
      }
    </div>
  </section>`;
}

function renderStats(data, upcoming) {
  const active = data.series.filter((series) => series.enabled).length;
  const missingTime = data.series.filter((series) => {
    const release = getNextAnnouncementRelease(series, data.settings);
    return release?.missingTime;
  }).length;

  return `<section class="stats">
    <div><small>Series</small><span>${data.series.length}</span></div>
    <div><small>Active</small><span>${active}</span></div>
    <div><small>Today/tomorrow</small><span>${upcoming.length}</span></div>
    <div><small>Missing time</small><span>${missingTime}</span></div>
  </section>`;
}

function selectedDiscordChannelIds(settings) {
  const raw = Array.isArray(settings.discordChannelIds) && settings.discordChannelIds.length
    ? settings.discordChannelIds
    : settings.discordChannelId
      ? [settings.discordChannelId]
      : [];
  return new Set(raw.map((id) => cleanString(id)).filter(Boolean));
}

function selectedDiscordRoleIds(settings, arrayKey, legacyKey) {
  const raw = Array.isArray(settings[arrayKey]) && settings[arrayKey].length
    ? settings[arrayKey]
    : settings[legacyKey]
      ? [settings[legacyKey]]
      : [];
  return new Set(raw.map((id) => cleanString(id)).filter(Boolean));
}

function renderServerAccordion(title, meta, content, open = false, extraClass = "") {
  const className = ["server-accordion", extraClass].filter(Boolean).join(" ");
  return `<details class="${escapeHtml(className)}" ${open ? "open" : ""}>
    <summary class="server-summary">
      <span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(meta)}</small></span>
    </summary>
    <div class="server-accordion-body">${content}</div>
  </details>`;
}

function renderDiscordChannelSettings(settings, channelGroups, discordEnabled) {
  const selected = selectedDiscordChannelIds(settings);
  const visibleIds = new Set();

  const groups = channelGroups.length
    ? channelGroups
        .map((guild) => {
          const rows = guild.channels
            .map((channel) => {
              visibleIds.add(channel.id);
              const checked = selected.has(channel.id);
              const canUse = channel.canView && channel.canSend;
              const disabled = !canUse && !checked;
              const prefix = channel.kind === "forum-post" ? "Post" : "Text";
              const label = channel.kind === "forum-post"
                ? `${channel.parentName || "Forum"} / ${channel.name}`
                : `#${channel.name}`;
              const state = canUse
                ? "ready"
                : channel.canView
                  ? "missing send"
                  : "missing access";
              return `<label class="channel-row ${canUse ? "" : "disabled"}">
                <input type="checkbox" name="discordChannelIds" value="${escapeHtml(channel.id)}" ${
                  checked ? "checked" : ""
                } ${disabled ? "disabled" : ""}>
                <span class="channel-name"><small>${escapeHtml(prefix)}</small>${escapeHtml(label)}</span>
                <span class="channel-state ${canUse ? "ok" : "bad"}">${escapeHtml(state)}</span>
              </label>`;
            })
            .join("");
          const selectedCount = guild.channels.filter((channel) => selected.has(channel.id)).length;
          const meta = selectedCount
            ? `${selectedCount} selected`
            : `${guild.channels.length} channel${guild.channels.length === 1 ? "" : "s"}`;
          const content = `<div class="channel-grid">${rows || '<p class="muted-text">No announcement channels found.</p>'}</div>`;

          return renderServerAccordion(guild.name, meta, content, selectedCount > 0, "channel-group");
        })
        .join("")
    : `<p class="muted-text">${
        discordEnabled
          ? "Discord is connected, but no channel cache is available yet. Refresh this page in a moment."
          : "Discord token is missing, so channels cannot be loaded."
      }</p>`;

  const missingSelected = [...selected].filter((id) => !visibleIds.has(id));
  const preserved = missingSelected
    .map(
      (id) => `<label class="channel-row disabled">
        <input type="checkbox" name="discordChannelIds" value="${escapeHtml(id)}" checked>
        <span class="channel-name">${escapeHtml(id)}</span>
        <span class="channel-state bad">not visible</span>
      </label>`
    )
    .join("");

  return `<div class="span-2 channel-picker">
    <label class="check boxed-check">
      <input type="checkbox" name="automaticDiscordPostsEnabled" ${toFormBoolean(automaticPostsEnabled(settings))} ${automaticPostsLocked() ? 'disabled' : ''}>
      <span>Automatic Discord posts</span>
    </label>
    ${automaticPostsLocked() ? '<div class="notice">Automatic posts disabled by server configuration (DISCORD_AUTO_POSTS=false).</div>' : ''}
    <div class="field-label">Discord announcement channels</div>
    <input type="hidden" name="discordChannelIds" value="">
    ${groups}
    ${preserved ? renderServerAccordion("Configured IDs", `${missingSelected.length} not visible`, `<div class="channel-grid">${preserved}</div>`, true, "channel-group") : ""}
  </div>`;
}

function renderRolePicker({ name, title, description, selected, roleGroups, discordEnabled }) {
  const visibleIds = new Set();
  const groups = roleGroups.length
    ? roleGroups
        .map((guild) => {
          const rows = guild.roles
            .map((role) => {
              visibleIds.add(role.id);
              const checked = selected.has(role.id);
              const state = role.canMention ? (role.mentionable ? "mentionable" : "bot permission") : "not mentionable";
              return `<label class="role-row ${role.canMention ? "" : "disabled"}">
                <input type="checkbox" name="${escapeHtml(name)}" value="${escapeHtml(role.id)}" ${checked ? "checked" : ""}>
                <span class="role-dot" style="--role-color:${escapeHtml(role.color)}"></span>
                <span class="role-name"><small>Role</small>@${escapeHtml(role.name)}</span>
                <span class="role-state ${role.canMention ? "ok" : "bad"}">${escapeHtml(state)}</span>
              </label>`;
            })
            .join("");
          const selectedCount = guild.roles.filter((role) => selected.has(role.id)).length;
          const meta = selectedCount
            ? `${selectedCount} selected`
            : `${guild.roles.length} role${guild.roles.length === 1 ? "" : "s"}`;
          const content = `<div class="role-grid">${rows || '<p class="muted-text">No usable roles found.</p>'}</div>`;

          return renderServerAccordion(guild.name, meta, content, selectedCount > 0, "role-group");
        })
        .join("")
    : `<p class="muted-text">${
        discordEnabled
          ? "Discord is connected, but no role cache is available yet. Refresh this page in a moment."
          : "Discord token is missing, so roles cannot be loaded."
      }</p>`;

  const missingSelected = [...selected].filter((id) => !visibleIds.has(id));
  const preserved = missingSelected
    .map(
      (id) => `<label class="role-row disabled">
        <input type="checkbox" name="${escapeHtml(name)}" value="${escapeHtml(id)}" checked>
        <span class="role-dot"></span>
        <span class="role-name"><small>Configured</small>${escapeHtml(id)}</span>
        <span class="role-state bad">not visible</span>
      </label>`
    )
    .join("");

  return `<div class="role-picker">
    <div class="role-picker-title">
      <strong>${escapeHtml(title)}</strong>
      <span>${escapeHtml(description)}</span>
    </div>
    <input type="hidden" name="${escapeHtml(name)}" value="">
    ${groups}
    ${preserved ? renderServerAccordion("Configured IDs", `${missingSelected.length} not visible`, `<div class="role-grid">${preserved}</div>`, true, "role-group") : ""}
  </div>`;
}

function renderDiscordRoleSettings(settings, roleGroups, discordEnabled) {
  const releaseSelected = selectedDiscordRoleIds(settings, "discordReleaseRoleIds", "discordReleaseRoleId");
  const languageSelected = selectedDiscordRoleIds(settings, "discordLanguageRoleIds", "discordLanguageRoleId");
  const missingSelected = selectedDiscordRoleIds(settings, "discordMissingTimeRoleIds", "discordMissingTimeRoleId");

  return `<div class="span-2 role-settings">
    <div>
      <div class="field-label">Discord role mentions</div>
      <p class="muted-text">Selected roles are pinged only in matching automatic release posts. Pick one role per server if the bot posts to multiple Discord servers.</p>
    </div>
    ${renderRolePicker({
      name: "discordReleaseRoleIds",
      title: "Timed main releases",
      description: "Normal episodes with a known release time.",
      selected: releaseSelected,
      roleGroups,
      discordEnabled
    })}
    ${renderRolePicker({
      name: "discordLanguageRoleIds",
      title: "Language releases",
      description: "Dub or language-version posts with their own known time.",
      selected: languageSelected,
      roleGroups,
      discordEnabled
    })}
    ${renderRolePicker({
      name: "discordMissingTimeRoleIds",
      title: "Time missing fallback",
      description: "Posts that use the configured missing-time fallback.",
      selected: missingSelected,
      roleGroups,
      discordEnabled
    })}
  </div>`;
}

function renderSettingsTab(key, label, detail) {
  return `<button type="button" class="settings-tab" data-settings-target="${escapeHtml(key)}">
    <span>${escapeHtml(label)}</span>
    <small>${escapeHtml(detail)}</small>
  </button>`;
}

function renderSettingsSection(key, eyebrow, title, description, content) {
  const active = key === "discord" ? " is-active" : "";
  return `<section class="settings-section${active}" id="settings-${escapeHtml(key)}" data-settings-section="${escapeHtml(key)}">
    <div class="section-title">
      <p class="eyebrow">${escapeHtml(eyebrow)}</p>
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(description)}</p>
    </div>
    <div class="settings-section-body">${content}</div>
  </section>`;
}

function renderSettingsScript() {
  return `<script>
    (() => {
      const tabs = [...document.querySelectorAll("[data-settings-target]")];
      const sections = [...document.querySelectorAll("[data-settings-section]")];
      const savebar = document.querySelector("[data-settings-savebar]");
      const valid = new Set(sections.map((section) => section.dataset.settingsSection));
      const normalize = (value) => {
        const key = String(value || "").replace(/^#?settings-/, "").replace(/^#/, "");
        return valid.has(key) ? key : "discord";
      };
      const show = (target) => {
        const key = normalize(target);
        tabs.forEach((tab) => {
          const active = tab.dataset.settingsTarget === key;
          tab.classList.toggle("active", active);
          tab.setAttribute("aria-selected", active ? "true" : "false");
        });
        sections.forEach((section) => {
          section.classList.toggle("is-active", section.dataset.settingsSection === key);
        });
        if (savebar) savebar.hidden = key === "import" || key === "backup";
        localStorage.setItem("anime-sheduler-settings-tab", key);
        history.replaceState(null, "", "#settings-" + key);
      };
      tabs.forEach((tab) => tab.addEventListener("click", () => show(tab.dataset.settingsTarget)));
      show(location.hash || localStorage.getItem("anime-sheduler-settings-tab"));
    })();
  </script>`;
}

function renderSettings(settings, discordEnabled, channelGroups = [], roleGroups = [], dataStats = {}) {
  const enabledLanguages = normalizeEnabledLanguageCodes(settings.enabledLanguageCodes || ["de"]);
  const enabledDubLanguage = enabledLanguages[0] || "";
  const preferredScheduleLanguage = normalizePreferredScheduleLanguage(settings.preferredScheduleLanguage);
  const scheduleLanguageOptions = [
    `<option value="" ${preferredScheduleLanguage ? "" : "selected"}>Automatic</option>`,
    ...LANGUAGE_OPTIONS.map(
      (language) => `<option value="${escapeHtml(language.code)}" ${
        preferredScheduleLanguage === language.code ? "selected" : ""
      }>${escapeHtml(language.label)}</option>`
    )
  ].join("");
  const dubLanguageOptions = [
    `<option value="" ${enabledDubLanguage ? "" : "selected"}>None</option>`,
    ...LANGUAGE_OPTIONS.map(
      (language) => `<option value="${escapeHtml(language.code)}" ${
        enabledDubLanguage === language.code ? "selected" : ""
      }>${escapeHtml(language.label)}</option>`
    )
  ].join("");

  const scheduleFields = `<div class="grid-form settings-field-grid">
    <label>
        <span>Time zone</span>
        <input name="timeZone" value="${escapeHtml(settings.timeZone)}" placeholder="Europe/Berlin">
      </label>
      <label>
        <span>Reminder minutes</span>
        <input type="number" min="0" name="reminderMinutes" value="${escapeHtml(settings.reminderMinutes)}">
      </label>
      <label>
        <span>Calendar lookahead days</span>
        <input type="number" min="1" name="lookaheadDays" value="${escapeHtml(settings.lookaheadDays)}">
      </label>
      <label>
        <span>Scheduler seconds</span>
        <input type="number" min="30" name="schedulerIntervalSeconds" value="${escapeHtml(settings.schedulerIntervalSeconds)}">
      </label>
      <label>
        <span>Discord list limit</span>
        <input type="number" min="1" name="summaryLimit" value="${escapeHtml(settings.summaryLimit)}">
      </label>
      <label>
        <span>Missing time post</span>
        <input name="missingTimePostTime" value="${escapeHtml(settings.missingTimePostTime || "18:00")}" placeholder="18:00">
      </label>
      <label>
        <span>Weekly completion digest day</span>
        <select name="completionDigestDay">${WEEKDAYS.map((day) => option(day.key, day.label, settings.completionDigestDay || "sunday")).join("")}</select>
      </label>
      <label>
        <span>Weekly completion digest time</span>
        <input type="time" step="60" name="completionDigestTime" value="${escapeHtml(settings.completionDigestTime || "18:00")}" required>
      </label>
      <p class="span-2">After the individual completion notice, unhandled series are collected in one weekly Discord digest. Times use the configured time zone. Manage confirmations in <a href="/completion">Completion</a>.</p>
    </div>`;

  const liveChartFields = `<div class="grid-form settings-field-grid">
      <label class="check span-2 boxed-check">
        <input type="checkbox" name="liveChartSyncEnabled" ${toFormBoolean(settings.liveChartSyncEnabled)}>
        <span>Update from LiveChart once per day</span>
      </label>
      <label>
        <span>LiveChart sync time</span>
        <input type="time" step="60" name="liveChartSyncTime" value="${escapeHtml(settings.liveChartSyncTime)}" required>
      </label>
      <label>
        <span>Last LiveChart sync</span>
        <input value="${escapeHtml(formatSyncStatus(settings))}" readonly>
      </label>
      <div class="form-actions span-2">
        <button type="submit" class="button secondary" name="settingsAction" value="sync-livechart" data-livechart-sync-button ${dataStats.syncStatus?.running ? 'disabled' : ''}>Sync LiveChart now</button>
      </div>
      <div class="span-2">${renderLiveChartSyncStatus(dataStats.syncStatus)}</div>
      <label class="check span-2 boxed-check">
        <input type="checkbox" name="liveChartDiscoveryEnabled" ${toFormBoolean(settings.liveChartDiscoveryEnabled)}>
        <span>Automatically add new series with German subtitles or German audio</span>
      </label>
      <label>
        <span>Daily new-series check time</span>
        <input type="time" step="60" name="liveChartDiscoveryTime" value="${escapeHtml(settings.liveChartDiscoveryTime)}" required>
      </label>
      <label>
        <span>Last new-series check</span>
        <input value="${escapeHtml(dataStats.discovery?.lastAttemptAt ? formatChangelogDate(dataStats.discovery.lastAttemptAt, settings) : 'Not checked yet')}" readonly>
      </label>
      <div class="span-2" role="status" id="newSeriesStatus">${escapeHtml(dataStats.discoveryStatus?.running
        ? dataStats.discoveryStatus.progress : dataStats.discovery?.summary || '')}</div>
      ${dataStats.discovery?.error || dataStats.discoveryStatus?.error ? `<div class="notice error span-2">${escapeHtml(dataStats.discoveryStatus?.error || dataStats.discovery.error)}</div>` : ''}
      <div class="form-actions span-2">
        <button type="submit" class="button secondary" name="settingsAction" value="discover-livechart" ${dataStats.discoveryStatus?.running ? 'disabled' : ''}>Check and add new series now</button>
      </div>
    </div>`;

  const languageFields = `<div class="settings-language-panel">
        <label>
          <span>Main subtitle schedule</span>
          <select name="preferredScheduleLanguage">${scheduleLanguageOptions}</select>
        </label>
        <label>
          <span>Automatically enabled dub</span>
          <select name="enabledLanguageCodes">${dubLanguageOptions}</select>
        </label>
      </div>`;

  return `<section class="settings-console">
    <aside class="settings-sidebar" aria-label="Settings sections">
      <div class="settings-sidebar-title">
        <strong>Settings</strong>
        <span>${discordEnabled ? "Discord connected" : "Discord offline"}</span>
      </div>
      ${renderSettingsTab("discord", "Discord", "Channels and forum posts")}
      ${renderSettingsTab("mentions", "Mentions", "Role pings per release type")}
      ${renderSettingsTab("schedule", "Scheduler", "Timing and summaries")}
      ${renderSettingsTab("livechart", "LiveChart", "Daily sync controls")}
      ${renderSettingsTab("languages", "Languages", "Subtitle schedule and dubs")}
      ${renderSettingsTab("import", "Import", "CSV season updates")}
      ${renderSettingsTab("backup", "Backup", "Export and restore data")}
    </aside>
    <div class="settings-content">
      <form class="settings-form" method="post" action="/settings">
        ${renderSettingsSection("discord", "Discord", "Announcement Targets", "Choose where automatic release posts and summaries should be sent.", renderDiscordChannelSettings(settings, channelGroups, discordEnabled))}
        ${renderSettingsSection("mentions", "Discord", "Role Mentions", "Pick role pings for main releases, language versions, and missing-time fallback posts.", renderDiscordRoleSettings(settings, roleGroups, discordEnabled))}
        ${renderSettingsSection("schedule", "Timing", "Scheduler", "Control release timing, reminder behavior, and Discord summary sizes.", scheduleFields)}
        ${renderSettingsSection("livechart", "Sync", "LiveChart", "Run the daily LiveChart refresh and inspect the latest sync status.", liveChartFields)}
        ${renderSettingsSection("languages", "Languages", "Subtitles and Dubs", "Choose the main subtitle schedule and dubbed versions independently.", languageFields)}
        <div class="settings-savebar" data-settings-savebar>
          <span>Changes apply after saving.</span>
          <button type="submit">Save settings</button>
        </div>
      </form>
      ${renderImportPanel()}
      ${renderBackupPanel(dataStats)}
    </div>
  </section>
  ${renderSettingsScript()}
  ${dataStats.discoveryStatus?.running ? `<script>
    const pollNewSeries = async () => {
      try {
        const response = await fetch('/api/livechart/status');
        if (!response.ok) throw new Error('Status unavailable');
        const job = await response.json();
        if (!job.running) return location.reload();
        document.getElementById('newSeriesStatus').textContent = job.progress;
      } catch { /* Retain the current status during a temporary connection failure. */ }
      setTimeout(pollNewSeries, 3000);
    }; setTimeout(pollNewSeries, 3000);
  </script>` : ''}`;
}

function renderImportPanel() {
  return `<section class="settings-section" id="settings-import" data-settings-section="import">
    <div class="section-title">
      <p class="eyebrow">Season Tools</p>
      <h2>CSV Import</h2>
      <p>Paste a CSV or upload a file. Uploaded CSV files are parsed in memory and are not stored.</p>
    </div>
    <div class="import-layout">
      <form method="post" action="/import" class="stack import-card">
        <label>
          <span>Paste CSV</span>
          <textarea name="csv" rows="10" placeholder="title,service,premiere,rldate,nextep,epcount,..."></textarea>
        </label>
        <div class="inline-options">
          <label class="check"><input type="checkbox" name="updateExisting" checked> Update existing series</label>
          <label class="check"><input type="checkbox" name="overwriteSchedule"> Overwrite schedule and episodes from CSV</label>
        </div>
        <div class="form-actions">
          <button type="submit">Import pasted CSV</button>
        </div>
      </form>
      <form method="post" action="/import-file" enctype="multipart/form-data" class="stack import-card">
        <label>
          <span>Upload CSV file</span>
          <input type="file" name="csvFile" accept=".csv,text/csv" required>
        </label>
        <p class="muted-text">The file is read once, imported, and discarded. Maximum upload size: 10 MB.</p>
        <div class="inline-options">
          <label class="check"><input type="checkbox" name="updateExisting" checked> Update existing series</label>
          <label class="check"><input type="checkbox" name="overwriteSchedule"> Overwrite schedule and episodes from CSV</label>
        </div>
        <div class="form-actions">
          <button type="submit">Upload and import</button>
        </div>
      </form>
    </div>
  </section>`;
}

function renderBackupPanel(dataStats = {}) {
  const seriesCount = Number.isFinite(dataStats.series) ? dataStats.series : 0;
  const postsCount = Number.isFinite(dataStats.posts) ? dataStats.posts : 0;

  return `<section class="settings-section" id="settings-backup" data-settings-section="backup">
    <div class="section-title">
      <p class="eyebrow">Data Portability</p>
      <h2>Database Backup</h2>
      <p>Export the complete JSON database before moving servers, then restore it on the new installation.</p>
    </div>
    <div class="backup-grid">
      <article class="backup-card">
        <div>
          <h3>Export database</h3>
          <p class="muted-text">Downloads settings, series, language tracks, finished states, post history, selected Discord channels, and role settings.</p>
        </div>
        <div class="backup-stats">
          <span><strong>${escapeHtml(seriesCount)}</strong> series</span>
          <span><strong>${escapeHtml(postsCount)}</strong> post logs</span>
        </div>
        <div class="form-actions">
          <a class="button" href="/database/export">Download backup</a>
          ${dataStats.hasRestoreSnapshot ? '<a class="button secondary" href="/database/rollback-copy">Download pre-restore backup</a>' : ""}
        </div>
      </article>
      <form method="post" action="/database/import" enctype="multipart/form-data" class="stack backup-card">
        <div>
          <h3>Restore database</h3>
          <p class="muted-text">Upload an Anime Sheduler JSON backup to review its contents before replacing this instance’s database.</p>
        </div>
        <label>
          <span>Backup JSON</span>
          <input type="file" name="databaseFile" accept=".json,application/json" required>
        </label>
        <div class="form-actions">
          <button type="submit">Review backup</button>
        </div>
      </form>
    </div>
  </section>`;
}

function renderBackupRestoreReview({ current, incoming, token }, notice = "") {
  const ids = (value) => value.join(", ") || "None";
  const enabled = (value) => value ? "On" : "Off";
  const scheduled = (value, time) => value ? `On at ${time}` : "Off";
  const values = (data) => [
    ["Series", data.series],
    ["Post logs", data.posts],
    ["Discord channels", ids(data.discordChannelIds)],
    ["Release roles", ids(data.discordReleaseRoleIds)],
    ["Language roles", ids(data.discordLanguageRoleIds)],
    ["Missing-time roles", ids(data.discordMissingTimeRoleIds)],
    ["Automatic Discord posts (saved setting)", enabled(data.automaticDiscordPostsEnabled)],
    ["Time zone", data.timeZone],
    ["Daily LiveChart sync", scheduled(data.liveChartSyncEnabled, data.liveChartSyncTime)],
    ["Daily LiveChart discovery", scheduled(data.liveChartDiscoveryEnabled, data.liveChartDiscoveryTime)]
  ];
  const next = values(incoming);
  const rows = values(current).map(([label, before], index) => {
    const [, after] = next[index];
    return `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(before)}</td>
      <td>${before === after ? escapeHtml(after) : `<strong>${escapeHtml(after)}</strong>`}</td></tr>`;
  }).join("");

  return renderPage("Review backup restore", `<section class="panel">
    <div class="section-title"><div>
      <h1>Review backup restore</h1>
      <p>Confirm to replace this instance’s database. The previous database will be saved as a pre-restore backup.</p>
    </div></div>
    ${notice ? `<div class="notice error" role="status">${escapeHtml(notice)}</div>` : ""}
    ${automaticPostsLocked() ? '<p class="notice">Automatic Discord posts are disabled by this server’s configuration.</p>' : ""}
    <div class="table-wrap"><table>
      <thead><tr><th scope="col">Item</th><th scope="col">Current database</th><th scope="col">Uploaded backup</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <form class="form-actions" method="post" action="/database/restore">
      <input type="hidden" name="restoreToken" value="${escapeHtml(token)}">
      <a class="button secondary" href="/settings#settings-backup">Cancel</a>
      <button type="submit">Restore this backup</button>
    </form>
  </section>`);
}

function renderServiceBadges(value, preferredService = "") {
  const services = splitServiceNames(value);
  if (!services.length) return `<span class="service-empty">-</span>`;
  const postService = pickPreferredService(value, preferredService);

  return `<div class="service-stack">${services
    .map((service) => {
      const colors = serviceStyle(service);
      const selected = postService && service.toLowerCase() === postService.toLowerCase();
      const fallback = service.toLowerCase() === "youtube" && postService.toLowerCase() !== "youtube";
      return `<span class="service-badge ${selected ? "selected" : ""} ${
        fallback ? "fallback" : ""
      }" title="${selected ? "Used for Discord posts" : "Available service"}" style="--service-bg:${colors.bg};--service-border:${colors.border};--service-ink:${colors.ink};">${escapeHtml(service)}</span>`;
    })
    .join("")}</div>`;
}

function renderPreferredServiceOptions(series) {
  const services = splitServiceNames(series.service);
  const selected = normalizePreferredService(series.preferredService, series.service);
  const autoLabel = services.some((service) => service.toLowerCase() === "youtube") && services.length > 1
    ? "Auto (prefer non-YouTube)"
    : "Auto";
  const options = [`<option value="" ${selected ? "" : "selected"}>${escapeHtml(autoLabel)}</option>`];

  for (const service of services) {
    options.push(
      `<option value="${escapeHtml(service)}" ${
        selected.toLowerCase() === service.toLowerCase() ? "selected" : ""
      }>${escapeHtml(service)}</option>`
    );
  }

  return options.join("");
}

function releaseDateKey(release, settings) {
  const value = release?.dateTime || release?.date;
  if (!value) return "";
  const date = value.setZone(settings.timeZone || "Europe/Berlin");
  return date.isValid ? date.toISODate() : "";
}

function renderUpcomingTime(release, settings) {
  if (!release) return `<div class="date-stack muted-date"><span>-</span></div>`;

  const localeDate = release.dateTime || release.date;
  if (!localeDate) return `<div class="date-stack muted-date"><span>-</span></div>`;

  const date = localeDate.setZone(settings.timeZone || "Europe/Berlin").setLocale("en");
  if (!date.isValid) return `<div class="date-stack muted-date"><span>-</span></div>`;

  return `<div class="date-stack ${release.missingTime ? "missing" : ""}">
    <span class="date-time">${escapeHtml(release.missingTime ? "time missing" : date.toFormat("HH:mm"))}</span>
  </div>`;
}

function renderUpcomingDay(date, title, items, settings, emptyText = "") {
  const rows = items.map(({ series, release }) => `<li>
    ${renderUpcomingTime(release, settings)}
    <span><a class="title-link" href="/series/${encodeURIComponent(series.id)}">${escapeHtml(series.title)}</a>
      <span class="episode-stack">${formatEpisodeEntries(series, release)
        .map((entry) => `<span class="episode-line ${escapeHtml(entry.kind)}">${escapeHtml(entry.text)}</span>`)
        .join("")}</span>
    </span>
    ${renderServiceBadges(series.service, series.preferredService)}
  </li>`).join("");

  return `<section class="upcoming-day">
    <div class="upcoming-day-header">
      <h3>${escapeHtml(title)}</h3>
      <span>${escapeHtml(date.setLocale("en").toFormat("dd LLL yyyy"))}</span>
    </div>
    <ol class="upcoming-list">${rows || `<li class="empty">${escapeHtml(emptyText)}</li>`}</ol>
  </section>`;
}

function renderUpcoming(upcoming, settings, discordEnabled, now) {
  const buckets = [
    { title: "Today", date: now, empty: "No releases today." },
    { title: "Tomorrow", date: now.plus({ days: 1 }), empty: "No releases tomorrow." }
  ];
  const groups = buckets.map(({ title, date, empty }) => {
    const key = date.toISODate();
    const items = upcoming.filter(({ release }) => releaseDateKey(release, settings) === key);
    return renderUpcomingDay(date, title, items, settings, empty);
  }).join("");

  return `<section class="panel">
    <div class="section-title split">
      <div>
        <h2>Upcoming Episodes</h2>
        <p>Only releases scheduled for today and tomorrow are shown here.</p>
      </div>
      <form class="form-actions" method="post" action="/post-upcoming">
        <a class="button secondary" href="/calendar">View calendar</a>
        <button type="submit" ${discordEnabled ? "" : "disabled"}>Post to Discord</button>
      </form>
    </div>
    <div class="upcoming-days">${groups}</div>
  </section>`;
}

function renderRecentlyReleased(series, now) {
  const cutoff = now.minus({ days: 7 });
  const recent = series
    .filter((entry) => entry.discoveredRelease)
    .map((entry) => ({
      entry,
      date: DateTime.fromISO(entry.discoveredRelease.at).setZone(now.zoneName)
    }))
    .filter(({ date }) => date >= cutoff && date <= now)
    .sort((a, b) => b.date.toMillis() - a.date.toMillis());
  if (!recent.length) return "";
  const rows = recent.map(({ entry, date }) => {
    const release = entry.discoveredRelease;
    const languages = [release.dub ? "German audio" : "", release.subtitle ? "German subtitles" : ""].filter(Boolean).join(" and ");
    const episodes = release.episodeCount === 1 ? "Episode 1" : `All ${release.episodeCount} episodes`;
    return `<li>
      <time datetime="${escapeHtml(release.at)}">${escapeHtml(date.setLocale("en").toFormat("dd LLL yyyy HH:mm"))}</time>
      <span><a class="title-link" href="/series/${encodeURIComponent(entry.id)}">${escapeHtml(entry.title)}</a>
        <small>${escapeHtml(`${episodes} · ${languages}`)}</small>
      </span>
      ${renderServiceBadges(release.service)}
    </li>`;
  }).join("");
  return `<section class="panel">
    <div class="section-title"><h2>Recently released</h2></div>
    <ol class="upcoming-list">${rows}</ol>
  </section>`;
}

function renderCalendar({ series, settings }) {
  const zone = settings.timeZone || "Europe/Berlin";
  const now = DateTime.now().setZone(zone);
  const days = Math.max(1, parseInteger(settings.lookaheadDays) ?? 14);
  const releasesByDate = new Map();
  for (const item of listUpcoming(series, settings, days, now)) {
    const key = releaseDateKey(item.release, settings);
    if (!releasesByDate.has(key)) releasesByDate.set(key, []);
    releasesByDate.get(key).push(item);
  }
  const groups = Array.from(releasesByDate, ([key, items]) => {
    const date = DateTime.fromISO(key, { zone, locale: "en" });
    return renderUpcomingDay(date, date.toFormat("cccc"), items, settings);
  }).join("");
  return renderPage("Release Calendar", `<section class="panel">
    <div class="section-title split">
      <div>
        <h1>Release Calendar</h1>
        <p>${days === 1 ? "Today" : `Next ${days} days, including today`} · ${escapeHtml(zone)}</p>
      </div>
      <a class="button secondary" href="/settings#settings-schedule">Calendar settings</a>
    </div>
    <div class="upcoming-days">${groups || '<p class="empty">No scheduled episodes in this period.</p>'}</div>
  </section>${renderRecentlyReleased(series, now)}`);
}

function renderSeriesTable(seriesList, settings, emptyText = "No series imported yet.") {
  const renderEpisodeStack = (series, release) =>
    `<div class="episode-stack compact">${formatEpisodeEntries(series, release)
      .map((entry) => `<span class="episode-line ${escapeHtml(entry.kind)}">${escapeHtml(entry.text)}</span>`)
      .join("")}</div>`;

  const rows = seriesList
    .map((series) => {
      const release = getNextAnnouncementRelease(series, settings);
      const enabled = series.enabled ? "Active" : "Off";
      const releaseDate = (release?.dateTime || release?.date)?.setZone(settings.timeZone || "Europe/Berlin");
      const day = releaseDate?.isValid ? releaseDate.setLocale("en").toFormat("cccc") : "-";
      const time = release?.missingTime ? "time missing" : releaseDate?.isValid ? releaseDate.toFormat("HH:mm") : "-";
      const nextDate = releaseDate?.isValid ? releaseDate.toISODate() : "-";
      const css = series.enabled ? "pill on" : "pill off";
      return `<tr>
        <td><a class="title-link" href="/series/${escapeHtml(series.id)}">${escapeHtml(series.title)}</a></td>
        <td>${renderServiceBadges(series.service, series.preferredService)}</td>
        <td>${escapeHtml(day)}<small>${escapeHtml(time)}</small></td>
        <td>${escapeHtml(nextDate)}</td>
        <td>${renderEpisodeStack(series, release)}</td>
        <td>${escapeHtml(formatReleaseDate(release, settings, false))}</td>
        <td><span class="${css}">${enabled}</span></td>
        <td><a class="button secondary" href="/series/${escapeHtml(series.id)}">Edit</a></td>
      </tr>`;
    })
    .join("");

  return `<section class="panel wide">
    <div class="section-title split">
      <div>
        <h2>Series</h2>
        <p>Edit release day, time, manual delays, and episode numbers.</p>
      </div>
      <input class="search" id="seriesSearch" placeholder="Search...">
    </div>
    <div class="table-wrap">
      <table id="seriesTable">
        <thead>
          <tr>
            <th>Title</th>
            <th>Service</th>
            <th>Pattern</th>
            <th>Next date</th>
            <th>Episode</th>
            <th>Next post</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>${rows || `<tr><td colspan="8">${escapeHtml(emptyText)}</td></tr>`}</tbody>
      </table>
    </div>
    <script>
      const input = document.getElementById('seriesSearch');
      const rows = [...document.querySelectorAll('#seriesTable tbody tr')];
      input?.addEventListener('input', () => {
        const term = input.value.toLowerCase();
        rows.forEach((row) => {
          row.style.display = row.textContent.toLowerCase().includes(term) ? '' : 'none';
        });
      });
    </script>
  </section>`;
}

function renderDashboard(data, discordEnabled, query) {
  const now = DateTime.now().setZone(data.settings.timeZone || "Europe/Berlin");
  const upcoming = listUpcomingTodayTomorrow(data.series, data.settings, now);
  const dashboardSeries = data.series.filter((series) => !isSeriesComplete(series));
  return renderPage(
    APP_NAME,
    `${messageFromQuery(query)}
    ${renderHero(data, discordEnabled)}
    ${renderStats(data, upcoming)}
    <div class="main-column">
      ${renderUpcoming(upcoming, data.settings, discordEnabled, now)}
      ${renderSeriesTable(dashboardSeries, data.settings, "No active or pending series. Finished entries are in the Finished tab.")}
    </div>`
  );
}

function formatLifecycleDate(value, settings, fallback = "Not set") {
  const text = cleanString(value);
  if (!text) return fallback;

  const date = DateTime.fromISO(text, { zone: settings.timeZone || "Europe/Berlin" });
  if (!date.isValid) return fallback;
  return date.setLocale("en").toFormat("dd LLL yyyy HH:mm");
}

function renderFinishedPage(data, query, syncStatus = {}) {
  const now = DateTime.now().setZone(data.settings.timeZone || "Europe/Berlin");
  const finished = data.series
    .filter((series) => isSeriesComplete(series))
    .sort((a, b) => cleanString(b.finishedAt || b.updatedAt).localeCompare(cleanString(a.finishedAt || a.updatedAt)));

  const rows = finished
    .map((series) => {
      const deletionDate = getFinishedDeletionDate(series, data.settings);
      const isDue = deletionDate && now >= deletionDate;
      const cleanup = deletionDate
        ? deletionDate.setLocale("en").toFormat("dd LLL yyyy HH:mm")
        : series.discoveredRelease ? "Recorded after release"
        : series.completionAcknowledged ? "Waiting for completion date" : "Awaiting confirmation";
      const totalUpdated = Number.isFinite(series.episodeCount)
        ? formatLifecycleDate(series.episodeCountUpdatedAt, data.settings)
        : "No total count";
      return `<tr>
        <td><a class="title-link" href="/series/${escapeHtml(series.id)}">${escapeHtml(series.title)}</a></td>
        <td>${renderServiceBadges(series.service, series.preferredService)}</td>
        <td>${Number.isFinite(series.episodeCount) ? escapeHtml(series.episodeCount) : "-"}</td>
        <td>${escapeHtml(formatLifecycleDate(series.finishedAt, data.settings))}</td>
        <td>${escapeHtml(totalUpdated)}</td>
        <td>
          <span class="pill ${isDue ? "warn" : "off"}">${escapeHtml(isDue ? "Due on next sync" : cleanup)}</span>
          ${isDue ? `<small>${escapeHtml(cleanup)}</small>` : ""}
        </td>
        <td><a class="button secondary" href="/series/${escapeHtml(series.id)}">Edit</a></td>
      </tr>`;
    })
    .join("");

  return renderPage(
    "Finished Series",
    `${messageFromQuery(query)}
    <section class="hero-panel">
      <div>
        <p class="eyebrow">Archive</p>
        <h1>Finished Series</h1>
      </div>
      <div class="hero-meta">
        <span>${finished.length} finished</span>
        <a href="/completion">Manage completion reminders</a>
      </div>
    </section>
    <section class="panel wide">
      <div class="section-title split">
        <div>
          <h2>Finished Entries</h2>
          <p>Archive of completed releases. Manage confirmations in <a href="/completion">Completion</a>. Unhandled entries stay in the archive; handled entries stay for at least one month after confirmation. A later change to the total episode count can extend this period.</p>
        </div>
        <form method="post" action="/sync-livechart-all">
          <input type="hidden" name="returnTo" value="/finished">
          <button type="submit" class="button secondary" data-livechart-sync-button ${syncStatus.running ? 'disabled' : ''}>Sync LiveChart now</button>
        </form>
      </div>
      ${renderLiveChartSyncStatus(syncStatus)}
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Title</th>
              <th>Service</th>
              <th>Total</th>
              <th>Finished</th>
              <th>Total updated</th>
              <th>Cleanup</th>
              <th></th>
            </tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="7">No finished series yet.</td></tr>'}</tbody>
        </table>
      </div>
    </section>`
  );
}

function completionReminderStatus(series, settings) {
  if (series.discoveredRelease) return "Recorded after release. Discord reminders are off.";
  if (series.completionAcknowledged) {
    return `Handled. Reminders stopped. Confirmed: ${formatLifecycleDate(series.completionAcknowledgedAt, settings)}`;
  }
  const notifiedAt = DateTime.fromISO(cleanString(series.completionNotifiedAt), { zone: settings.timeZone || "Europe/Berlin" });
  if (notifiedAt.isValid) {
    return `Included in the weekly digest. Completion notice sent: ${formatLifecycleDate(series.completionNotifiedAt, settings)}`;
  }
  const firstNotice = getCompletionNotificationDate(series, settings);
  return firstNotice
    ? `First notice: ${formatLifecycleDate(firstNotice.toISO(), settings)}. Included in the weekly digest after this notice is sent.`
    : "Waiting for completion date. Included in the weekly digest after the first notice is sent.";
}

function renderCompletionPage(data, query) {
  const handledView = query.view === "handled";
  const completed = data.series.filter((series) => isSeriesComplete(series) && !series.discoveredRelease);
  const openCount = completed.filter((series) => !series.completionAcknowledged).length;
  const handledCount = completed.length - openCount;
  const visible = completed
    .filter((series) => Boolean(series.completionAcknowledged) === handledView)
    .sort((a, b) => cleanString(b.finishedAt || b.updatedAt).localeCompare(cleanString(a.finishedAt || a.updatedAt)));
  const digestDay = WEEKDAYS.find((day) => day.key === data.settings.completionDigestDay)?.label || "Sunday";
  const digestTime = data.settings.completionDigestTime || "18:00";
  const nextDigest = getNextCompletionDigestDate(data.settings, DateTime.now());
  const returnTo = handledView ? "/completion?view=handled" : "/completion";
  const rows = visible.map((series) => `<tr>
    <td><a class="title-link" href="/series/${escapeHtml(series.id)}">${escapeHtml(series.title)}</a></td>
    <td>${renderServiceBadges(series.service, series.preferredService)}</td>
    <td>${escapeHtml(formatLifecycleDate(series.finishedAt, data.settings))}</td>
    <td>${escapeHtml(completionReminderStatus(series, data.settings))}</td>
    <td>
      <form method="post" action="/series/${escapeHtml(series.id)}/completion" class="completion-confirmation">
        <input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">
        <label class="check"><input type="checkbox" name="completionAcknowledged" ${toFormBoolean(series.completionAcknowledged)}> Completion handled</label>
        <button type="submit" class="button secondary">Save</button>
      </form>
    </td>
  </tr>`).join("");
  return renderPage("Completion", `${messageFromQuery(query)}
    <section class="hero-panel">
      <div>
        <p class="eyebrow">Confirmations</p>
        <h1>Completion</h1>
        <p>Mark completed series as handled to stop Discord reminders.</p>
      </div>
      <div class="hero-meta">
        <span>${openCount} open</span>
        <span>${handledCount} handled</span>
      </div>
    </section>
    <section class="panel wide">
      <div class="section-title split">
        <div>
          <h2>Weekly completion digest</h2>
          <p>One week after finishing, each series receives one individual notice. Unhandled series then appear together in one weekly Discord digest.</p>
          <p>Every ${escapeHtml(digestDay)} at ${escapeHtml(digestTime)} (${escapeHtml(data.settings.timeZone || "Europe/Berlin")}).${nextDigest ? ` Next: ${escapeHtml(formatLifecycleDate(nextDigest.toISO(), data.settings))}.` : ""} <a href="/settings#settings-schedule">Change in Settings</a></p>
        </div>
      </div>
      <nav class="completion-views" aria-label="Completion views">
        <a class="button ${handledView ? "secondary" : ""}" href="/completion" ${handledView ? "" : 'aria-current="page"'}>Open (${openCount})</a>
        <a class="button ${handledView ? "" : "secondary"}" href="/completion?view=handled" ${handledView ? 'aria-current="page"' : ""}>Handled (${handledCount})</a>
      </nav>
      <p>${handledView ? "Uncheck Completion handled and save to resume weekly reminders." : "Entries waiting for their first notice are shown here too. Checking Completion handled also cancels that first notice."}</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Title</th><th>Service</th><th>Finished</th><th>Reminder status</th><th>Confirmation</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="5">${handledView ? "No handled completions yet." : "No open completions."}</td></tr>`}</tbody>
        </table>
      </div>
    </section>`);
}

function changelogSourceLabel(source) {
  const labels = {
    manual: "Manual",
    "csv-import": "CSV import",
    "livechart-import": "LiveChart import",
    "livechart-sync": "LiveChart sync",
    "pre-post-livechart-sync": "Pre-post sync",
    "scheduler-post": "Scheduler post",
    "livechart-cleanup": "LiveChart cleanup"
  };
  return labels[cleanString(source)] || cleanString(source) || "Unknown";
}

function changelogActionLabel(action) {
  const labels = {
    created: "Created",
    updated: "Updated",
    deleted: "Deleted"
  };
  return labels[cleanString(action)] || cleanString(action) || "Updated";
}

function changelogActionClass(action) {
  if (action === "created") return "on";
  if (action === "deleted") return "warn";
  return "off";
}

function formatChangelogDate(value, settings) {
  const date = DateTime.fromISO(cleanString(value), { zone: settings.timeZone || "Europe/Berlin" });
  if (!date.isValid) return "Unknown";
  return date.setLocale("en").toFormat("dd LLL yyyy HH:mm");
}

function renderChangeDetails(entry) {
  const changes = Array.isArray(entry.changes) ? entry.changes : [];
  if (!changes.length) {
    const action = cleanString(entry.action);
    const text = action === "created" ? "Entry created." : action === "deleted" ? "Entry deleted." : "No field differences recorded.";
    return `<span class="muted-text">${escapeHtml(text)}</span>`;
  }

  const renderValue = (value) => {
    const text = cleanString(value) || "-";
    if (text === "-") return `<span class="change-empty">-</span>`;

    const maxLength = 120;
    const label = text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
    if (/^https?:\/\//i.test(text)) {
      let urlLabel = label;
      try {
        const url = new URL(text);
        const path = url.pathname.length > 54 ? `${url.pathname.slice(0, 53)}...` : url.pathname;
        urlLabel = `${url.hostname}${path}`;
      } catch {
        urlLabel = label;
      }
      return `<a class="change-value" href="${escapeHtml(text)}" target="_blank" rel="noreferrer" title="${escapeHtml(text)}">${escapeHtml(urlLabel)}</a>`;
    }

    return `<span class="change-value" title="${escapeHtml(text)}">${escapeHtml(label)}</span>`;
  };

  return `<ul class="change-list">${changes
    .map(
      (change) => `<li>
        <strong>${escapeHtml(change.label || change.field)}</strong>
        ${renderValue(change.before)}
        <span class="change-arrow">-&gt;</span>
        ${renderValue(change.after)}
      </li>`
    )
    .join("")}</ul>`;
}

function renderChangelogPage(data, query) {
  const entries = Array.isArray(data.changeLog) ? data.changeLog : [];
  const rows = entries
    .map((entry) => {
      const title = cleanString(entry.title) || "Unknown series";
      const titleHtml = entry.seriesId
        ? `<a class="title-link" href="/series/${escapeHtml(entry.seriesId)}">${escapeHtml(title)}</a>`
        : escapeHtml(title);

      return `<tr>
        <td>${escapeHtml(formatChangelogDate(entry.createdAt, data.settings))}</td>
        <td><span class="pill ${changelogActionClass(entry.action)}">${escapeHtml(changelogActionLabel(entry.action))}</span></td>
        <td>${escapeHtml(changelogSourceLabel(entry.source))}</td>
        <td>${titleHtml}</td>
        <td>${renderChangeDetails(entry)}</td>
      </tr>`;
    })
    .join("");

  return renderPage(
    "Changelog",
    `${messageFromQuery(query)}
    <section class="hero-panel">
      <div>
        <p class="eyebrow">Last 7 Days</p>
        <h1>Changelog</h1>
      </div>
      <div class="hero-meta">
        <span>${entries.length} entries</span>
        <span>Auto-pruned after 7 days</span>
      </div>
    </section>
    <section class="panel wide">
      <div class="section-title">
        <h2>Recent Changes</h2>
        <p>Shows series creations, edits, CSV import updates, LiveChart updates, scheduler advances, and deletions from the last 7 days.</p>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Action</th>
              <th>Source</th>
              <th>Series</th>
              <th>Changes</th>
            </tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="5">No changes recorded in the last 7 days.</td></tr>'}</tbody>
        </table>
      </div>
    </section>`
  );
}

function renderSettingsPage(data, discordEnabled, query, channelGroups = [], roleGroups = [], discoveryStatus = {}, syncStatus = {}, hasRestoreSnapshot = false) {
  return renderPage(
    "Settings",
    `${messageFromQuery(query)}
    <section class="hero-panel">
      <div>
        <p class="eyebrow">Configuration</p>
        <h1>Settings</h1>
      </div>
      <div class="hero-meta">
        <span>Last sync: ${escapeHtml(formatSyncStatus(data.settings))}</span>
      </div>
    </section>
    <div class="settings-layout">
      ${renderSettings(data.settings, discordEnabled, channelGroups, roleGroups, {
        series: data.series.length,
        posts: data.posts.length,
        hasRestoreSnapshot,
        discovery: data.liveChartDiscovery,
        discoveryStatus,
        syncStatus
      })}
    </div>`
  );
}

function option(value, label, selected) {
  return `<option value="${escapeHtml(value)}" ${value === selected ? "selected" : ""}>${escapeHtml(label)}</option>`;
}

function renderDayOptions(selected) {
  return `<option value="">Not set</option>${WEEKDAYS.map((day) => option(day.key, day.label, selected)).join("")}`;
}

function renderStatusOptions(selected) {
  return STATUS_OPTIONS.map(([value, label]) => option(value, label, selected)).join("");
}

function languageFieldKey(code) {
  return normalizeLanguageCode(code).replace(/[^a-z0-9]+/g, "_");
}

function renderLanguageTrackSettings(series) {
  const tracks = normalizeLanguageTracks(series.languageTracks || []);
  const trackByCode = new Map(tracks.map((track) => [track.code, track]));
  const codes = new Set([...LANGUAGE_OPTIONS.map((language) => language.code), ...tracks.map((track) => track.code)]);

  const rows = [...codes]
    .map((code) => {
      const normalized = normalizeLanguageCode(code);
      const key = languageFieldKey(normalized);
      const track = trackByCode.get(normalized) || {
        code: normalized,
        label: languageLabel(normalized),
        enabled: false,
        available: false,
        nextEpisode: null
      };
      const availability = track.available ? "available" : "manual";
      return `<div class="language-track-row">
        <input type="hidden" name="languageCodes" value="${escapeHtml(normalized)}">
        <input type="hidden" name="languageAvailable_${escapeHtml(key)}" value="${track.available ? "1" : "0"}">
        <input type="hidden" name="languageWeekly_${escapeHtml(key)}" value="${track.weekly === false ? "0" : "1"}">
        <label class="check">
          <input type="checkbox" name="languageEnabled_${escapeHtml(key)}" ${toFormBoolean(track.enabled)}>
          <span>${escapeHtml(track.label)} dub</span>
        </label>
        <span class="language-short">${escapeHtml(languageShortLabel(normalized))}</span>
        <input type="number" min="0" name="languageEpisode_${escapeHtml(key)}" value="${
          Number.isFinite(track.nextEpisode) ? escapeHtml(track.nextEpisode) : ""
        }" placeholder="Episode">
        <input type="number" min="1" max="${MAX_EPISODE_BATCH_SIZE}" name="languageBatchSize_${escapeHtml(key)}" value="${escapeHtml(track.episodeBatchSize || 1)}" placeholder="Count">
        <select name="languageReleaseDay_${escapeHtml(key)}">${renderDayOptions(track.releaseDay || "")}</select>
        <input type="time" name="languageReleaseTime_${escapeHtml(key)}" value="${escapeHtml(track.releaseTime || "")}">
        <input type="date" name="languageNextDate_${escapeHtml(key)}" value="${escapeHtml(track.nextDate || "")}">
        <span class="track-state">${escapeHtml(availability)}</span>
      </div>`;
    })
    .join("");

  return `<div class="span-2 language-tracks">
    <div class="section-title compact">
      <h2>Dub Versions</h2>
      <p>Enable dubbed versions and enter their own episode number and date. A dub-only release does not need a main release; test posts use the next scheduled version.</p>
    </div>
    <div class="language-track-grid">${rows}</div>
  </div>`;
}

function renderSeriesLifecyclePanel(series, settings) {
  if (!isSeriesComplete(series)) return "";

  const deletionDate = getFinishedDeletionDate(series, settings);
  const basis = `Finished: ${formatLifecycleDate(series.finishedAt, settings)}${Number.isFinite(series.episodeCount)
    ? `. Total episode count last changed: ${formatLifecycleDate(series.episodeCountUpdatedAt, settings)}`
    : ""}`;
  const cleanup = deletionDate
    ? deletionDate.setLocale("en").toFormat("dd LLL yyyy HH:mm")
    : series.completionAcknowledged ? "Waiting for lifecycle data" : "Awaiting confirmation";
  const reminderStatus = completionReminderStatus(series, settings);

  return `<section class="panel lifecycle-panel">
    <div class="section-title split">
      <div>
        <h2>Finished Lifecycle</h2>
        <p>${escapeHtml(basis)}</p>
        ${series.discoveredRelease ? `<p>Release listed by LiveChart on ${escapeHtml(formatLifecycleDate(series.discoveredRelease.at, settings))}.</p>` : ""}
        <p>${escapeHtml(reminderStatus)} <a href="/completion">Manage completions</a></p>
      </div>
      <span class="pill off">Auto-delete: ${escapeHtml(cleanup)}</span>
    </div>
  </section>`;
}

function renderLiveChartDiagnosis(series, settings, check) {
  let content;
  if (series.scheduleMode === "manual") {
    content = "<p>This series uses Manual schedule. Its release dates come from the editor.</p>";
  } else if (!series.scheduleLink) {
    content = "<p>Add a LiveChart link to check this series.</p>";
  } else if (!check) {
    content = "<p>No check recorded for this LiveChart source yet.</p>";
  } else {
    const preferred = normalizePreferredScheduleLanguage(series.liveChartImportLanguage || settings.preferredScheduleLanguage);
    const messages = {
      "no-subtitle-match": preferred
        ? `LiveChart found no schedule with ${languageLabel(preferred)} subtitles.`
        : "LiveChart found no schedule for the selected subtitle language.",
      "no-upcoming-release": "LiveChart returned no upcoming release for this version.",
      finished: "LiveChart lists this release as ended.",
      "episode-unknown": "LiveChart has not specified the next episode.",
      "date-unknown": "LiveChart has not specified an exact release date.",
      "time-unknown": "LiveChart lists a date but has not specified a time.",
      scheduled: "LiveChart lists an episode, date and time."
    };
    const time = (iso) => {
      const local = DateTime.fromISO(iso).setZone(settings.timeZone || "Europe/Berlin");
      return `<time datetime="${escapeHtml(iso)}">${escapeHtml(local.setLocale("en").toFormat("dd LLL yyyy HH:mm"))}</time>`;
    };
    const releases = check.releases.map(({ code, status, service }) => {
      const version = code ? `${languageLabel(code)} dub` : "Original / subtitles";
      return `<li><strong>${escapeHtml(version)}</strong>${service ? ` (${escapeHtml(service)})` : ""}. ${escapeHtml(messages[status])}</li>`;
    }).join("");
    content = `
      <p>${check.successfulAt ? `Last successful check on ${time(check.successfulAt)}.` : "No successful check yet."}</p>
      ${check.error ? `<p>Check failed on ${time(check.attemptedAt)}. ${escapeHtml(check.error)}</p>` : ""}
      ${releases ? `${check.error ? "<p>Last successful result</p>" : ""}<ul>${releases}</ul>` : ""}`;
  }
  return `<section class="livechart-diagnosis" aria-label="LiveChart diagnosis">
    <h2>LiveChart diagnosis</h2>${content}
  </section>`;
}

function renderSeriesForm(series, settings, query, isNew = false, discordEnabled = true, syncStatus = {}, liveChartCheck = null) {
  const release = getNextAnnouncementRelease(series, settings);
  const action = isNew ? "/series" : `/series/${encodeURIComponent(series.id)}`;
  const title = isNew ? "New Series" : series.title;

  return renderPage(
    title,
    `${messageFromQuery(query)}
    <section class="panel wide">
      <div class="section-title split">
        <div>
          <h1>${escapeHtml(title)}</h1>
          <p>Next release: ${escapeHtml(formatReleaseDate(release, settings))}</p>
        </div>
        <a class="button secondary" href="/">Back</a>
      </div>
      ${isNew ? '' : renderLiveChartSyncStatus(syncStatus)}
      ${isNew ? '' : renderLiveChartDiagnosis(series, settings, liveChartCheck)}
      <form id="series-form" class="grid-form edit-form" method="post" action="${action}" data-series-id="${isNew ? '' : escapeHtml(series.id)}">
        ${isNew ? '' : `<input type="hidden" name="seriesFormBaseline" value="${escapeHtml(JSON.stringify(createSeriesFormBaseline(series)))}">`}
        <input type="hidden" name="seriesFormChangedFields" value="[]">
        <input type="hidden" name="liveChartLanguageStrict" value="${series.liveChartLanguageStrict ? '1' : '0'}">
        <input type="hidden" name="liveChartImportLanguage" value="${escapeHtml(series.liveChartImportLanguage || '')}">
        <input type="hidden" name="malId" value="${escapeHtml(series.malId || '')}">
        <input type="hidden" name="rawRelease" value="${escapeHtml(series.rawRelease || '')}">
        <label class="span-2">
          <span>LiveChart link</span>
          <input name="scheduleLink" value="${escapeHtml(series.scheduleLink)}" placeholder="https://www.livechart.me/anime/123/schedules">
        </label>
        <div class="span-2">
          <button type="button" class="button secondary" data-livechart-import>Load from LiveChart</button>
          <p data-livechart-import-status role="status" aria-live="polite"></p>
        </div>
        <label class="span-2">
          <span>Schedule source</span>
          <select name="scheduleMode">${option('livechart', 'Follow LiveChart', series.scheduleMode === 'manual' ? 'manual' : 'livechart')}${option('manual', 'Manual schedule', series.scheduleMode === 'manual' ? 'manual' : 'livechart')}</select>
          <span>Manual schedule protects dates, services and language versions from LiveChart sync. Loading a draft only changes this form; save when ready.</span>
        </label>
        <p class="span-2 muted-text">The main release fields below describe the original/subtitle release. For a dub-only release, clear the main Next episode, Next date and Release day, then enable its language and enter its episode and date under Dub Versions.</p>
        <label class="span-2">
          <span>Title</span>
          <input name="title" ${isNew ? '' : 'required'} value="${escapeHtml(series.title)}">
          ${isNew ? '<span id="series-title-status" role="status"></span>' : ''}
        </label>
        <label>
          <span>Service</span>
          <input name="service" value="${escapeHtml(series.service)}" placeholder="Crunchyroll">
        </label>
        <label>
          <span>Post service</span>
          <select name="preferredService">${renderPreferredServiceOptions(series)}</select>
        </label>
        <label class="span-2">
          <span>Streaming service ID</span>
          <input name="streamingServiceId" maxlength="1000" autocomplete="off" value="${escapeHtml(series.streamingServiceId)}">
        </label>
        <label class="span-2">
          <span>TVDB ID</span>
          <input name="tvdbId" maxlength="1000" autocomplete="off" value="${escapeHtml(series.tvdbId || '')}">
        </label>
        <label>
          <span>Status</span>
          <select name="status">${renderStatusOptions(series.status)}</select>
        </label>
        <label>
          <span>Premiere</span>
          <input type="date" name="premiereDate" value="${escapeHtml(series.premiereDate)}">
        </label>
        <label>
          <span>Release day</span>
          <select name="releaseDay">${renderDayOptions(series.releaseDay)}</select>
        </label>
        <label>
          <span>Time</span>
          <input type="time" name="releaseTime" value="${escapeHtml(series.releaseTime)}">
        </label>
        <label>
          <span>Next date</span>
          <input type="date" name="nextDate" value="${escapeHtml(series.nextDate)}">
        </label>
        <label>
          <span>Next episode</span>
          <input type="number" min="0" name="nextEpisode" value="${Number.isFinite(series.nextEpisode) ? escapeHtml(series.nextEpisode) : ""}">
        </label>
        <label>
          <span>Episodes this release</span>
          <input type="number" min="1" max="${MAX_EPISODE_BATCH_SIZE}" name="episodeBatchSize" value="${escapeHtml(series.episodeBatchSize || 1)}">
        </label>
        <label>
          <span>Total episodes</span>
          <input type="number" min="0" name="episodeCount" value="${Number.isFinite(series.episodeCount) ? escapeHtml(series.episodeCount) : ""}">
        </label>
        <div class="inline-options span-2">
          <button type="button" class="button secondary" data-release-preset="weekly">Weekly release</button>
          <button type="button" class="button secondary" data-release-preset="batch">One-time batch</button>
          <button type="button" class="button secondary" data-release-preset="complete">Complete series</button>
          <button type="button" class="button secondary" data-release-preset="pause">Pause main release</button>
          <span data-release-preset-status role="status">One-time batch needs no total. Batch and Pause switch the entire entry, including dubs, to Manual schedule. Complete series requires a total.</span>
        </div>
        <label class="span-2">
          <span>Image URL</span>
          <input name="imageUrl" value="${escapeHtml(series.imageUrl)}" placeholder="https://example.com/poster.jpg">
        </label>
        <label class="span-2">
          <span>Note</span>
          <textarea name="note" rows="4">${escapeHtml(series.note)}</textarea>
        </label>
        <div class="inline-options span-2">
          <label class="check"><input type="checkbox" name="enabled" ${toFormBoolean(series.enabled)}> Active</label>
          <label class="check"><input type="checkbox" name="weekly" ${toFormBoolean(series.weekly)}> Continue weekly</label>
        </div>
        <p class="span-2 muted-text">Manual schedule skips LiveChart for all versions. Continue weekly creates another main release seven days after each post. One-time batch stops that continuation; Pause main release also removes its pending date. Existing dub schedules keep their own weekly settings. Save to apply.</p>
        ${isSeriesComplete(series) ? `<div class="span-2">
          <input type="hidden" name="completionAcknowledgementPresent" value="1">
          <label class="check boxed-check"><input type="checkbox" name="completionAcknowledged" ${toFormBoolean(series.completionAcknowledged)}> Completion handled</label>
          <p class="muted-text">Check to stop weekly Discord reminders. Uncheck to resume. Open reminders keep this entry from automatic deletion.</p>
        </div>` : ""}
        ${renderLanguageTrackSettings(series)}
        <div class="form-actions span-2">
          <button type="submit">Save</button>
          ${
            isNew
              ? ""
              : '<button type="submit" data-livechart-sync-button ' + (syncStatus.running ? 'disabled ' : '') + 'formaction="' + action + '/sync-livechart">LiveChart sync</button>'
          }
          ${isNew ? "" : `<button type="button" class="button secondary" data-discord-preview-url="${action}/discord-preview" aria-controls="discord-post-preview">Preview Discord post</button>`}
          ${
            isNew
              ? ""
              : '<button type="submit" formaction="' +
                action +
                '/test-post" ' +
                (discordEnabled ? "" : "disabled") +
                ">Send test post</button>"
          }
        </div>
        ${isNew ? "" : `
          <p class="span-2" data-discord-preview-status role="status" hidden></p>
          <section class="discord-preview span-2" id="discord-post-preview" data-discord-preview hidden aria-label="Discord post preview">
            <p>Preview of the current form. No changes saved or messages sent.</p>
            <div class="discord-preview-card">
              <h3 data-discord-preview-title></h3>
              <p data-discord-preview-description></p>
              <dl class="discord-preview-fields" data-discord-preview-fields></dl>
            </div>
            <dl class="discord-preview-fields">
              <dt>Configured target channel IDs</dt>
              <dd data-discord-preview-channels></dd>
              <dt>Configured role mentions</dt>
              <dd data-discord-preview-roles></dd>
            </dl>
          </section>`}
      </form>
    </section>
    <script src="/livechart-import.js" defer></script>
    ${isNew ? "" : '<script src="/discord-preview.js" defer></script>'}
    ${isNew ? '' : renderSeriesLifecyclePanel(series, settings)}
    ${
      isNew
        ? ""
        : `<section class="panel danger">
            <h2>Delete</h2>
            <p>Removes this series from the bot data store.</p>
            <form method="post" action="${action}/delete" onsubmit="return confirm('Delete this series?')">
              <button type="submit">Delete series</button>
            </form>
          </section>`
    }`
  );
}

function formToSeries(body, id = "") {
  const rawCodes = Array.isArray(body.languageCodes) ? body.languageCodes : body.languageCodes ? [body.languageCodes] : [];
  const languageTracks = rawCodes
    .map((code) => {
      const normalized = normalizeLanguageCode(code);
      const key = languageFieldKey(normalized);
      return {
        code: normalized,
        label: languageLabel(normalized),
        enabled: body[`languageEnabled_${key}`] === "on",
        available: body[`languageAvailable_${key}`] === "1",
        nextEpisode: parseInteger(body[`languageEpisode_${key}`]),
        episodeBatchSize: parseInteger(body[`languageBatchSize_${key}`]),
        releaseDay: cleanString(body[`languageReleaseDay_${key}`]),
        releaseTime: cleanString(body[`languageReleaseTime_${key}`]),
        nextDate: cleanString(body[`languageNextDate_${key}`]),
        ...(Object.hasOwn(body, `languageWeekly_${key}`) ? { weekly: body[`languageWeekly_${key}`] === "1" } : {})
      };
    })
    .filter((track) => track.code);
  const germanTrack = languageTracks.find((track) => track.code === "de");

  return {
    id,
    title: cleanString(body.title),
    service: cleanString(body.service),
    preferredService: cleanString(body.preferredService),
    streamingServiceId: cleanString(body.streamingServiceId),
    ...(body.completionAcknowledgementPresent === "1" ? { completionAcknowledged: body.completionAcknowledged === "on" } : {}),
    ...(Object.hasOwn(body, "tvdbId") ? { tvdbId: cleanString(body.tvdbId) } : {}),
    premiereDate: cleanString(body.premiereDate),
    releaseDay: cleanString(body.releaseDay),
    releaseTime: cleanString(body.releaseTime),
    nextDate: cleanString(body.nextDate),
    nextEpisode: parseInteger(body.nextEpisode),
    episodeBatchSize: parseInteger(body.episodeBatchSize),
    languageTracks,
    dubNextEpisode: germanTrack?.nextEpisode ?? null,
    episodeCount: parseInteger(body.episodeCount),
    scheduleLink: cleanString(body.scheduleLink),
    ...(Object.hasOwn(body, "scheduleMode") ? { scheduleMode: body.scheduleMode === "manual" ? "manual" : "livechart" } : {}),
    ...(Object.hasOwn(body, "liveChartLanguageStrict") ? { liveChartLanguageStrict: body.liveChartLanguageStrict === "1" } : {}),
    ...(Object.hasOwn(body, "liveChartImportLanguage") ? { liveChartImportLanguage: normalizePreferredScheduleLanguage(body.liveChartImportLanguage) } : {}),
    ...(Object.hasOwn(body, "malId") ? { malId: cleanString(body.malId) } : {}),
    ...(Object.hasOwn(body, "rawRelease") ? { rawRelease: cleanString(body.rawRelease) } : {}),
    imageUrl: cleanString(body.imageUrl),
    note: cleanString(body.note),
    status: cleanString(body.status) || "unknown",
    enabled: body.enabled === "on",
    weekly: body.weekly === "on",
    dubbed: Boolean(germanTrack?.enabled)
  };
}

export function createWebApp(store, discord, rootDir = process.cwd(), options = {}) {
  const app = express();
  app.use(express.urlencoded({ extended: false, limit: "5mb" }));
  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(path.join(rootDir, "public")));
  app.use('/api/livechart/series-preview', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(requireBasicAuth);
  const discovery = options.discovery || getDiscoveryController(store);
  const liveChartSync = options.liveChartSync || getLiveChartSyncController(store);
  const readLiveChartTitle = options.fetchTitle || fetchLiveChartTitle;
  const readSeriesDraft = options.fetchSeriesDraft || fetchLiveChartSeriesDraft;
  let pendingBackupReview;
  let backupReviewTimer;
  const clearBackupReview = () => {
    pendingBackupReview = undefined;
    clearTimeout(backupReviewTimer);
  };
  const stageBackupReview = (review) => {
    clearBackupReview();
    pendingBackupReview = { ...review, token: randomUUID(), expiresAt: Date.now() + BACKUP_REVIEW_TTL_MS };
    backupReviewTimer = setTimeout(clearBackupReview, BACKUP_REVIEW_TTL_MS).unref();
    return pendingBackupReview;
  };
  app.post('/api/livechart/series-preview', asyncRoute(async (req, res) => {
    const scheduleLink = typeof req.body.scheduleLink === 'string' ? req.body.scheduleLink.trim() : '';
    if (!liveChartId(scheduleLink)) return res.status(400).json({ error: 'Enter a valid LiveChart anime link.' });
    const seriesId = typeof req.body.seriesId === 'string' ? req.body.seriesId.trim() : '';
    if (seriesId && !store.getSeries(seriesId)) return res.status(404).json({ error: 'Series not found.' });
    const duplicateResponse = (existing) => res.status(409).json({ title: existing.title, existingSeriesId: existing.id });
    const existing = findDuplicateSeries(store.listSeries(), { scheduleLink }, seriesId);
    if (existing) return duplicateResponse(existing);
    try {
      const draft = await readSeriesDraft(scheduleLink, { settings: store.getSettings(),
        existingSeries: seriesId ? store.getSeries(seriesId) : null });
      const duplicate = findDuplicateSeries(store.listSeries(), draft, seriesId);
      if (duplicate) return duplicateResponse(duplicate);
      return res.json({ draft });
    } catch (error) {
      return res.status(502).json({ error: error.message || 'Could not load the series from LiveChart.' });
    }
  }));
  app.get('/livechart', (req, res) => res.redirect('/settings#settings-livechart'));
  app.get('/api/livechart/status', (req, res) => res.json(discovery.status()));
  app.get('/api/livechart/sync-status', (req, res) => res.set('Cache-Control', 'no-store').json(liveChartSync.status()));
  app.post('/api/livechart/title', asyncRoute(async (req, res) => {
    const scheduleLink = cleanString(req.body.scheduleLink);
    if (!liveChartId(scheduleLink)) return res.status(400).json({ error: 'Enter a valid LiveChart anime link.' });
    const existing = findDuplicateSeries(store.listSeries(), { scheduleLink });
    if (existing) return res.status(409).json({ title: existing.title, existingSeriesId: existing.id });
    try {
      return res.json({ title: await readLiveChartTitle(scheduleLink) });
    } catch (error) {
      return res.status(502).json({ error: error.message });
    }
  }));

  app.get(
    "/",
    asyncRoute(async (req, res) => {
      res.send(renderDashboard(store.snapshot(), discord.enabled, req.query));
    })
  );

  app.get("/calendar", (req, res) => res.send(renderCalendar(store.snapshot())));

  app.get(
    "/finished",
    asyncRoute(async (req, res) => {
      res.send(renderFinishedPage(store.snapshot(), req.query, liveChartSync.status()));
    })
  );

  app.get(
    "/completion",
    asyncRoute(async (req, res) => {
      res.send(renderCompletionPage(store.snapshot(), req.query));
    })
  );

  app.get(
    "/changelog",
    asyncRoute(async (req, res) => {
      res.send(renderChangelogPage(store.snapshot(), req.query));
    })
  );

  app.get(
    "/settings",
    asyncRoute(async (req, res) => {
      const [channelGroups, roleGroups, hasRestoreSnapshot] = await Promise.all([
        discord.listTextChannels().catch((error) => {
          console.warn(`Could not load Discord channels: ${error.message}`);
          return [];
        }),
        discord.listMentionRoles().catch((error) => {
          console.warn(`Could not load Discord roles: ${error.message}`);
          return [];
        }),
        store.hasRestoreSnapshot()
      ]);
      res.send(renderSettingsPage(store.snapshot(), discord.enabled, req.query, channelGroups, roleGroups, discovery.status(), liveChartSync.status(), hasRestoreSnapshot));
    })
  );

  app.post(
    "/settings",
    asyncRoute(async (req, res) => {
      await store.updateSettings({ ...req.body,
        liveChartDiscoveryEnabled: Boolean(req.body.liveChartDiscoveryEnabled),
        automaticDiscordPostsEnabled: Boolean(req.body.automaticDiscordPostsEnabled)
      });
      if (cleanString(req.body.settingsAction) === 'discover-livechart') {
        try {
          discovery.start();
          return res.redirect('/settings#settings-livechart');
        } catch (error) {
          return redirectToSettings(res, 'livechart', 'error', error.message);
        }
      }
      if (cleanString(req.body.settingsAction) === "sync-livechart") {
        try {
          liveChartSync.start();
          return res.redirect('/settings#settings-livechart');
        } catch (error) {
          return redirectToSettings(res, "livechart", "error", error.message);
        }
      }
      res.redirect("/settings?ok=Settings saved");
    })
  );

  app.post(
    "/import",
    asyncRoute(async (req, res) => {
      try {
        const csv = cleanString(req.body.csv);
        if (!csv) return redirectToSettings(res, "import", "error", "CSV is missing");
        const result = await store.importCsv(csv, {
          updateExisting: req.body.updateExisting === "on",
          overwriteSchedule: req.body.overwriteSchedule === "on"
        });
        return redirectToSettings(res, "import", "ok", importResultMessage(result));
      } catch (error) {
        return redirectToSettings(res, "import", "error", error.message);
      }
    })
  );

  app.post(
    "/import-file",
    upload.single("csvFile"),
    asyncRoute(async (req, res) => {
      try {
        const csv = uploadedText(req.file, "CSV");
        if (!cleanString(csv)) return redirectToSettings(res, "import", "error", "CSV is missing");
        const result = await store.importCsv(csv, {
          updateExisting: req.body.updateExisting === "on",
          overwriteSchedule: req.body.overwriteSchedule === "on"
        });
        return redirectToSettings(res, "import", "ok", importResultMessage(result));
      } catch (error) {
        return redirectToSettings(res, "import", "error", error.message);
      }
    })
  );

  app.get(
    "/database/export",
    asyncRoute(async (req, res) => {
      const data = store.snapshot();
      const now = DateTime.now().setZone(data.settings.timeZone || "Europe/Berlin");
      const filename = `anime-sheduler-backup-${now.toFormat("yyyyLLdd-HHmm")}.json`;
      const payload = {
        app: APP_NAME,
        version: APP_VERSION,
        exportedAt: now.toISO(),
        data
      };

      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.type("application/json").send(JSON.stringify(payload, null, 2));
    })
  );

  app.post(
    "/database/import",
    upload.single("databaseFile"),
    asyncRoute(async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const json = uploadedText(req.file, "Backup");
        const review = stageBackupReview(store.prepareBackupRestore(backupDataFromJson(json)));
        return res.send(renderBackupRestoreReview(review));
      } catch (error) {
        return redirectToSettings(res, "backup", "error", error.message);
      }
    })
  );

  app.post(
    "/database/restore",
    asyncRoute(async (req, res) => {
      res.set("Cache-Control", "no-store");
      const review = pendingBackupReview;
      if (!review || req.body?.restoreToken !== review.token || Date.now() >= review.expiresAt) {
        return redirectToSettings(res, "backup", "error", "This backup review is no longer available. Upload the backup again.");
      }
      clearBackupReview();
      try {
        const result = await store.restoreBackup(review);
        if (!result.restored) {
          const updated = stageBackupReview({ ...review, current: result.current });
          return res.status(409).send(renderBackupRestoreReview(updated, "The current database changed. Review the updated comparison before restoring."));
        }
        return redirectToSettings(res, "backup", "ok", `Backup restored: ${result.series} series, ${result.posts} post logs. The previous database is available as a pre-restore backup.`);
      } catch (error) {
        return redirectToSettings(res, "backup", "error", error.message);
      }
    })
  );

  app.get(
    "/database/rollback-copy",
    asyncRoute(async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const json = await store.readRestoreSnapshot();
        return res.attachment("anime-sheduler-before-restore.json").type("application/json").send(json);
      } catch {
        return redirectToSettings(res, "backup", "error", "No pre-restore backup is available to download.");
      }
    })
  );

  app.post(
    "/post-upcoming",
    asyncRoute(async (req, res) => {
      const data = store.snapshot();
      const upcoming = listUpcomingTodayTomorrow(data.series, data.settings);
      const message = buildUpcomingSummary(upcoming, data.settings, data.settings.summaryLimit);
      try {
        await discord.post(message);
        await store.addPostLog({
          type: "manual-summary",
          message: typeof message === "string" ? message : `Upcoming Episodes summary (${upcoming.length} item(s))`
        });
        res.redirect("/?ok=Summary posted");
      } catch (error) {
        res.redirect(`/?error=${encodeURIComponent(error.message)}`);
      }
    })
  );

  app.post(
    "/sync-livechart-all",
    asyncRoute(async (req, res) => {
      const returnTo = cleanString(req.body.returnTo) === "/finished" ? "/finished" : "/settings";
      try {
        liveChartSync.start();
        res.redirect(returnTo === '/settings' ? '/settings#settings-livechart' : returnTo);
      } catch (error) {
        res.redirect(`${returnTo}?error=${encodeURIComponent(error.message)}`);
      }
    })
  );

  app.get(
    "/series/new",
    asyncRoute(async (req, res) => {
      res.send(
        renderSeriesForm(
          {
            title: "",
            service: "",
            preferredService: "",
            streamingServiceId: "",
            tvdbId: "",
            premiereDate: "",
            releaseDay: "",
            releaseTime: "",
            nextDate: "",
            nextEpisode: null,
            episodeBatchSize: 1,
            episodeCount: null,
            languageTracks: [],
            scheduleLink: "",
            imageUrl: "",
            note: "",
            status: "planned",
            enabled: true,
            weekly: true,
            dubbed: false
          },
          store.getSettings(),
          req.query,
          true,
          discord.enabled
        )
      );
    })
  );

  app.post(
    "/series",
    asyncRoute(async (req, res) => {
      const input = formToSeries(req.body);
      try {
        store.assertUniqueSeries(input);
        if (!input.title) input.title = await readLiveChartTitle(input.scheduleLink);
        const series = await store.upsertSeries(input);
        res.redirect(`/series/${encodeURIComponent(series.id)}?ok=Series created`);
      } catch (error) {
        if (error.code === 'DUPLICATE_SERIES') return res.redirect(`/series/${encodeURIComponent(error.existingSeriesId)}?error=${encodeURIComponent(error.message)}`);
        res.status(400).send(renderSeriesForm(input, store.getSettings(), { error: error.message }, true, discord.enabled));
      }
    })
  );

  app.get(
    "/series/:id",
    asyncRoute(async (req, res) => {
      const series = store.getSeries(req.params.id);
      if (!series) return res.status(404).send(renderPage("Not Found", "<p>Series not found.</p>"));
      res.send(renderSeriesForm(series, store.getSettings(), req.query, false, discord.enabled,
        liveChartSync.status(), store.getLiveChartCheck?.(series)));
    })
  );

  app.post(
    "/series/:id",
    asyncRoute(async (req, res) => {
      const existing = store.getSeries(req.params.id);
      if (!existing) return res.redirect("/?error=Series not found");
      const input = mergeSeriesFormInput(existing, formToSeries(req.body, existing.id), req.body.seriesFormBaseline, req.body.seriesFormChangedFields);
      await store.upsertSeries({ ...existing, ...input });
      res.redirect(`/series/${encodeURIComponent(existing.id)}?ok=Series saved`);
    })
  );

  app.post(
    "/series/:id/completion",
    asyncRoute(async (req, res) => {
      const series = store.getSeries(req.params.id);
      if (!series) return res.status(404).send(renderPage("Not Found", "<p>Series not found.</p>"));
      if (!isSeriesComplete(series)) return res.status(400).send(renderPage("Completion pending", "<p>Completion can only be confirmed after all tracked releases finish.</p>"));
      await store.upsertSeries({ ...series, completionAcknowledged: req.body.completionAcknowledged === "on" });
      const returnTo = req.body.returnTo === "/completion?view=handled" ? "/completion?view=handled&" : "/completion?";
      res.redirect(`${returnTo}ok=Completion reminder updated`);
    })
  );

  app.post(
    "/series/:id/discord-preview",
    (req, res, next) => {
      res.set("Cache-Control", "no-store");
      const existing = store.getSeries(req.params.id);
      if (!existing) return res.status(404).json({ error: "Series not found." });
      if (!req.body || typeof req.body !== "object") return res.status(400).json({ error: "Series form is required." });

      try {
        const input = mergeSeriesFormInput(existing, formToSeries(req.body, existing.id), req.body.seriesFormBaseline, req.body.seriesFormChangedFields);
        const series = normalizeSeries({ ...existing, ...input }, existing);
        if (!series.title) return res.status(400).json({ error: "A series title is required." });
        store.assertUniqueSeries(series, existing);

        const settings = store.getSettings();
        const release = getNextAnnouncementRelease(series, settings);
        if (!release) return res.status(400).json({ error: "No release date could be calculated." });

        const [embed] = buildAnnouncement(series, release, settings).embeds;
        return res.json({ embed: embed.toJSON(), channelIds: getChannelIds(store), roleIds: releaseMentionRoleIds(release, settings) });
      } catch (error) {
        if (error.code === "INVALID_SERIES_FORM_BASELINE") return res.status(400).json({ error: error.message });
        if (error.code === "DUPLICATE_SERIES") return res.status(409).json({ error: error.message });
        return next(error);
      }
    }
  );

  app.post(
    "/series/:id/test-post",
    asyncRoute(async (req, res) => {
      const existing = store.getSeries(req.params.id);
      if (!existing) return res.redirect("/?error=Series not found");
      const input = mergeSeriesFormInput(existing, formToSeries(req.body, existing.id), req.body.seriesFormBaseline, req.body.seriesFormChangedFields);
      const patch = await store.upsertSeries({ ...existing, ...input });
      const release = getNextAnnouncementRelease(patch, store.getSettings(), DateTime.now());
      if (!release) return res.redirect(`/series/${encodeURIComponent(existing.id)}?error=No release date could be calculated`);
      const message = buildAnnouncement(patch, release, store.getSettings());
      try {
        await discord.post(message, undefined, { mentionRoleIds: releaseMentionRoleIds(release, store.getSettings()) });
        await store.addPostLog({ type: "manual-test", seriesId: patch.id, title: patch.title, message });
        res.redirect(`/series/${encodeURIComponent(existing.id)}?ok=Test post sent`);
      } catch (error) {
        res.redirect(`/series/${encodeURIComponent(existing.id)}?error=${encodeURIComponent(error.message)}`);
      }
    })
  );

  app.post(
    "/series/:id/sync-livechart",
    asyncRoute(async (req, res) => {
      const existing = store.getSeries(req.params.id);
      if (!existing) return res.redirect("/?error=Series not found");

      const input = mergeSeriesFormInput(existing, formToSeries(req.body, existing.id), req.body.seriesFormBaseline, req.body.seriesFormChangedFields);
      const patch = req.body.seriesFormBaseline ? input : { ...existing, ...input };
      try {
        liveChartSync.start({ seriesId: existing.id, patch });
        res.redirect(`/series/${encodeURIComponent(existing.id)}`);
      } catch (error) {
        res.redirect(`/series/${encodeURIComponent(existing.id)}?error=${encodeURIComponent(error.message)}`);
      }
    })
  );

  app.post(
    "/series/:id/delete",
    asyncRoute(async (req, res) => {
      await store.deleteSeries(req.params.id);
      res.redirect("/?ok=Series deleted");
    })
  );

  app.get(
    "/api/upcoming",
    asyncRoute(async (req, res) => {
      const data = store.snapshot();
      const upcoming = listUpcomingTodayTomorrow(data.series, data.settings).map(({ series, release }) => ({
        id: series.id,
        title: series.title,
        service: series.service,
        preferredService: series.preferredService || "",
        postService: pickPreferredService(series.service, series.preferredService),
        streamingServiceId: series.streamingServiceId || "",
        imageUrl: series.imageUrl,
        nextEpisode: release.episode,
        episodeEnd: release.episodeEnd,
        episodeBatchSize: release.episodeBatchSize,
        languageTracks: normalizeLanguageTracks(series.languageTracks || []).filter((track) => track.enabled),
        dubNextEpisode: series.dubbed && Number.isFinite(series.dubNextEpisode) ? series.dubNextEpisode : null,
        releaseAt: release.dateTime?.toISO() || null,
        date: release.date?.toISODate() || null,
        missingTime: release.missingTime
      }));
      res.json({ settings: data.settings, upcoming });
    })
  );

  app.get("/health", (req, res) => res.json({ ok: true }));

  app.use((error, req, res, next) => {
    if (error.code === 'INVALID_SERIES_FORM_BASELINE') {
      return res.status(400).send(renderPage("Reload entry", `<p>${escapeHtml(error.message)}</p>`));
    }
    if (error.code === 'DUPLICATE_SERIES') {
      return res.redirect(`/series/${encodeURIComponent(error.existingSeriesId)}?error=${encodeURIComponent(error.message)}`);
    }
    if (error instanceof multer.MulterError) {
      const tab = req.path.includes("database") ? "backup" : "import";
      const message = error.code === "LIMIT_FILE_SIZE" ? "Upload is too large. Maximum size is 10 MB." : error.message;
      return redirectToSettings(res, tab, "error", message);
    }
    return next(error);
  });

  app.use((error, req, res, next) => {
    console.error(error);
    res.status(500).send(renderPage("Error", `<pre>${escapeHtml(error.stack || error.message)}</pre>`));
  });

  return app;
}
