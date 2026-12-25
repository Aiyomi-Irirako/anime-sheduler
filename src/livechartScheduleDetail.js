import { load } from 'cheerio';
import { DateTime } from 'luxon';
import { MAX_EPISODE_BATCH_SIZE } from './constants.js';
import { fetchLiveChartHtml, liveChartId } from './livechartHttp.js';

export const RECENT_BATCH_LOOKBACK_HOURS = 48;
const MAX_SCHEDULE_DETAILS = 2;

function exactTimestamp(row) {
  return Number.isFinite(row.timestamp) && row.timestamp > 0 && row.timestamp < Number.MAX_SAFE_INTEGER;
}

function isGermanStreamingSchedule(row) {
  return /^(?:Streaming|Simulcast)(?:\s*\([^)]*\))?(?::\s*.+)?$/i.test(row.title) &&
    Boolean(row.services?.some(service => typeof service === 'string' && service.trim())) &&
    ((row.isSubbed && row.subtitleCodes?.includes('de')) || (row.isDub && row.audioCodes?.includes('de')));
}

function canCheckDetail(row, now, earliest) {
  if (!/^[1-9]\d*$/.test(row.scheduleId) || !Number.isSafeInteger(Number(row.scheduleId)) ||
      !isGermanStreamingSchedule(row) || /^Release ended\b/i.test(row.dateLabel)) return false;
  if (row.isReleased && (earliest >= now.toSeconds() || !/^Released\b/i.test(row.dateLabel))) return false;
  if (exactTimestamp(row)) {
    if (row.timestamp < earliest || (!row.isReleased && Number.isFinite(row.episode))) return false;
  } else {
    const date = DateTime.fromISO(row.approximateDate || row.partialDate || '', { zone: now.zone });
    const unit = row.precision === 1 ? 'year' : row.precision === 2 ? 'month' : 'day';
    if (date.isValid && date.endOf(unit).toSeconds() < earliest) return false;
    if (!row.isReleased && row.precision === 3 && row.partialDate && date.isValid && Number.isFinite(row.episode)) return false;
  }
  return true;
}

function parseBatchDetail(html) {
  const $ = load(html);
  const batches = [];
  $('.lc-countdown-grid[data-controller~="countdown-bar"]').each((_, element) => {
    const countdown = $(element);
    const link = countdown.next('.my-16dp').next('.flex').children('a[href^="/schedule?date="]');
    if (link.length !== 1 || !/^\/schedule\?date=\d{4}-\d{2}-\d{2}(?:&|$)/.test(link.attr('href'))) return;
    const time = link.children('time[datetime][data-formatted-temporal-format="release"][data-formatted-temporal-precision="4"]');
    if (time.length !== 1) return;
    const label = link.clone();
    label.children('time').remove();
    const episodes = Number(label.text().trim().match(/^All\s+([1-9]\d*)\s+EPs\s*·$/i)?.[1]);
    if (!Number.isSafeInteger(episodes) || episodes > MAX_EPISODE_BATCH_SIZE) return;
    const datetime = time.attr('datetime');
    if (!/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(datetime)) return;
    const date = DateTime.fromISO(datetime, { setZone: true });
    if (!date.isValid || date.toSeconds() <= 0) return;
    batches.push({
      episodes,
      timestamp: date.toSeconds(),
      countingDown: Number(countdown.attr('data-countdown-bar-timestamp')) > 0,
      released: /^Released\b/i.test(countdown.find('.lc-countdown-grid__placeholder').text().trim())
    });
  });
  return batches.length === 1 ? batches[0] : null;
}

export async function enrichGermanBatchSchedules(rows, scheduleLink, {
  fetchHtml = fetchLiveChartHtml, now = DateTime.now(), pastHours = RECENT_BATCH_LOOKBACK_HOURS
} = {}) {
  const animeId = liveChartId(scheduleLink);
  if (!animeId || !now.isValid) return rows;
  const path = new URL(scheduleLink).pathname.match(/^\/anime\/\d+(?:\/schedules(?:\/(\d+))?)?\/?$/);
  if (!path) return rows;
  const selectedId = path[1]?.replace(/^0+(?=\d)/, '');
  const current = now.toSeconds();
  const earliest = now.minus({ hours: Math.max(0, pastHours) }).toSeconds();
  const candidates = new Set(rows.filter(row => (!selectedId || row.scheduleId === selectedId) &&
    canCheckDetail(row, now, earliest)));
  const ids = [...new Set([...candidates].map(row => row.scheduleId))]
    .sort((left, right) => Number(right) - Number(left)).slice(0, MAX_SCHEDULE_DETAILS);
  if (!ids.length) return rows;

  const batches = new Map();
  for (const id of ids) {
    try {
      const html = await fetchHtml(`https://www.livechart.me/anime/${animeId}/schedules/${id}`);
      const detail = parseBatchDetail(html);
      if (detail && detail.timestamp >= earliest) batches.set(id, detail);
    } catch (error) {
      if ([403, 429].includes(error.status)) throw error;
      // The detail is optional. Keep the aggregate card on an ordinary failure.
    }
  }
  return rows.map(row => {
    const detail = candidates.has(row) && batches.get(row.scheduleId);
    if (!detail) return row;
    const ended = row.isReleased || detail.released;
    if (detail.timestamp > current && ended && !detail.countingDown) return row;
    return {
      ...row,
      verifiedBatchDetail: true,
      batch: true,
      episode: 1,
      episodeEnd: detail.episodes,
      batchEpisodeCount: detail.episodes,
      timestamp: detail.timestamp,
      precision: 4,
      partialDate: '',
      approximateDate: '',
      isReleased: detail.timestamp <= current && ended,
      dateLabel: detail.timestamp > current && ended ? `All ${detail.episodes} EPs` : row.dateLabel
    };
  });
}
