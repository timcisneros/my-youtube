type PermanentYouTubeUnavailableKind = 'ended_live' | 'removed';

/**
 * Classify source states that cannot become playable by retrying extraction.
 * Authentication, geo, age, and membership failures are intentionally absent:
 * a fresh authenticated attempt can legitimately recover those cases.
 */
function classifyPermanentYouTubeUnavailable(value: unknown): PermanentYouTubeUnavailableKind | null {
  const message = String(value || '').replace(/[\u2018\u2019]/g, "'");
  if (/live stream (?:recording )?is (?:no longer|not) available/i.test(message)) return 'ended_live';
  if (/video (?:has been|was) removed (?:by the uploader|for violating)/i.test(message)) return 'removed';
  if (/video is unavailable due to a copyright claim/i.test(message)) return 'removed';
  if (/account associated with this video has been terminated/i.test(message)) return 'removed';
  return null;
}

export { classifyPermanentYouTubeUnavailable };
export type { PermanentYouTubeUnavailableKind };
