/**
 * Format a count supplied by either an exact numeric source or an upstream
 * display label. Watch Next sometimes exposes only compact values such as
 * "1.9K"; those must remain compact because expanding them would invent
 * precision that the source did not provide.
 */
function formatStatCount(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || !Number.isInteger(value))) {
    return '';
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    return '';
  }

  const text = String(value).trim();
  if (!text || /^(?:nan|[+-]?infinity|null|undefined)$/i.test(text)) return '';

  // Strip existing ASCII grouping before applying it consistently. Everything
  // else (compact and localized labels) is already display text and is kept.
  const digits = text.replace(/,/g, '');
  if (!/^\d+$/.test(digits)) return text;
  const canonical = digits.replace(/^0+(?=\d)/, '');
  return canonical.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export { formatStatCount };
