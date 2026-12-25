import { DateTime } from 'luxon';
import { fetchLiveChartHtml, liveChartId } from './livechartHttp.js';
import { liveChartScheduleTarget, parseLiveChartMetadata } from './livechart.js';
import { buildDiscoveredSeries, hasUpcomingGermanRelease, selectGermanScheduleRows } from './livechartCatalog.js';
import { enrichGermanBatchSchedules } from './livechartScheduleDetail.js';
import { reconcileLiveChartServices } from './livechartServices.js';

// This loader only returns a draft; saving and enabling announcements remains a separate action.
export async function fetchLiveChartSeriesDraft(scheduleLink, {
  settings = {}, fetchHtml = fetchLiveChartHtml, now = DateTime.now(), existingSeries = null
} = {}) {
  const target = liveChartScheduleTarget(scheduleLink);
  const detailHtml = await fetchHtml(target.animeUrl, { ttlMs: 24 * 3600000 });
  const metadata = parseLiveChartMetadata(detailHtml, target.animeUrl);
  if (!metadata.title || /^LiveChart\.me$/i.test(metadata.title)) {
    throw new Error('No series title could be read from LiveChart. Check the link and try again.');
  }
  const scheduleHtml = await fetchHtml(target.schedulesUrl);
  const germanSettings = { ...settings, preferredScheduleLanguage: 'de', enabledLanguageCodes: ['de'] };
  const rows = selectGermanScheduleRows(scheduleHtml, germanSettings, target.scheduleId);
  const selection = { scheduleId: target.scheduleId, rows: await enrichGermanBatchSchedules(rows, target.scheduleLink, {
    fetchHtml, now, pastHours: 0
  }) };
  const source = { scheduleLink: target.scheduleLink, liveChartLanguageStrict: true, liveChartImportLanguage: 'de' };
  if (!hasUpcomingGermanRelease(scheduleHtml, germanSettings, now, selection)) {
    if (target.scheduleId) {
      throw new Error('The selected schedule has no upcoming German subtitle or dub release. Choose a matching schedule or use the anime link for manual scheduling.');
    }
    // Old catalogue titles may have an announced release that LiveChart does not list yet.
    // Do not replace any user-entered service, schedule, track, or activation fields.
    return { ...metadata, ...source, scheduleMode: 'manual' };
  }
  const draft = buildDiscoveredSeries({ ...metadata, scheduleLink: target.scheduleLink }, scheduleHtml,
    detailHtml, germanSettings, now, selection);
  const previous = existingSeries && liveChartId(existingSeries.scheduleLink) === target.animeId ? existingSeries : {};
  return {
    ...draft, service: reconcileLiveChartServices(previous, draft),
    ...source, scheduleMode: 'livechart'
  };
}
