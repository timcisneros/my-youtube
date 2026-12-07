// Normalize thumbnail URLs: ensure absolute https, strip double-protocol artifacts
function normalizeThumbnail(url: string) {
  if (!url) return '';
  // Strip any repeated protocol prefixes (e.g. "https:https://...")
  if (url.startsWith('https:https:') || url.startsWith('http:https:')) {
    url = url.slice(url.lastIndexOf('https:'));
  }
  // Protocol-relative → absolute
  if (url.startsWith('//')) url = 'https:' + url;
  return url;
}

function normalizeTag(raw: string) {
  const t = raw.replace(/^#/, '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);
  return t || null;
}

export { normalizeTag, normalizeThumbnail };
