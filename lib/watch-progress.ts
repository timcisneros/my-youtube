type PlayedRange = readonly [start: number, end: number];
type PlayedRanges = readonly PlayedRange[];

const MAX_PLAYED_RANGES = 256;
const WATCH_COMPLETION_THRESHOLD = 0.9;

function mergePlayedRanges(ranges: PlayedRanges): PlayedRange[] {
  const sorted = ranges.filter(([start, end]) => end > start).sort((left, right) => left[0] - right[0]);
  const merged: PlayedRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range[0] <= previous[1]) {
      merged[merged.length - 1] = [previous[0], Math.max(previous[1], range[1])];
    } else {
      merged.push(range);
    }
  }
  if (merged.length <= MAX_PLAYED_RANGES) return merged;
  return merged.sort((left, right) => (right[1] - right[0]) - (left[1] - left[0]))
    .slice(0, MAX_PLAYED_RANGES)
    .sort((left, right) => left[0] - right[0]);
}

function parsePlayedRanges(value: unknown): PlayedRanges | undefined {
  if (!Array.isArray(value) || value.length > MAX_PLAYED_RANGES) return undefined;
  const ranges: PlayedRange[] = [];
  for (const range of value) {
    if (!Array.isArray(range) || range.length !== 2) return undefined;
    const [start, end] = range;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return undefined;
    ranges.push([start, end]);
  }
  return mergePlayedRanges(ranges);
}

function playedDuration(ranges: PlayedRanges, duration: number) {
  return ranges.reduce((seconds, [start, end]) => seconds + Math.max(0, Math.min(duration, end) - start), 0);
}

function prepareMeasuredWatch(position: number, duration: number, incoming: PlayedRanges, stored: string | null | undefined) {
  const previous = stored ? parsePlayedRanges(JSON.parse(stored)) || [] : [];
  const ranges = mergePlayedRanges([...previous, ...incoming]);
  const completion = duration > 0 ? Math.min(1, playedDuration(ranges, duration) / duration) : 0;
  const completed = completion >= WATCH_COMPLETION_THRESHOLD && position >= duration * WATCH_COMPLETION_THRESHOLD;
  return {
    position: completed || (duration > 0 && position >= duration) ? 0 : position,
    ranges: JSON.stringify(ranges),
    completion,
  };
}

// Legacy rows have no measurement. Every consumer shares their historical
// interpretation while measured rows use coverage regardless of the playhead.
function watchCompletionSql(table: string) {
  const col = table ? table + '.' : '';
  return `COALESCE(${col}watch_completion, CASE
    WHEN ${col}duration <= 0 THEN 0
    WHEN ${col}last_position = 0 OR ${col}last_position >= ${col}duration THEN 1
    ELSE 1.0 * ${col}last_position / ${col}duration END)`;
}

// Older delayed checkpoints could update measured coverage without clearing
// a completed resume position. Normalize those rows when reading them.
function watchResumePositionSql(table = '') {
  const col = table ? table + '.' : '';
  return `CASE
    WHEN ${col}duration > 0 AND ${col}watch_completion >= ${WATCH_COMPLETION_THRESHOLD}
      AND ${col}last_position >= ${col}duration * ${WATCH_COMPLETION_THRESHOLD} THEN 0
    ELSE ${col}last_position END`;
}

export { parsePlayedRanges, playedDuration, prepareMeasuredWatch, watchCompletionSql, watchResumePositionSql, WATCH_COMPLETION_THRESHOLD };
export type { PlayedRanges };
