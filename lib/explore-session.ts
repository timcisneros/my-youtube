/** Accept the original base-36 IDs and timestamped IDs with a random suffix. */
export function normalizeExploreSessionId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(value) ? value : '';
}
