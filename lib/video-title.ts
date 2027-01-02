// The extractor sometimes supplies this exact synthetic title when the
// upstream response has no metadata. Only match the current video's ID.
export function videoTitle(value: unknown, videoId: string): string {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || title === videoId) return '';
  const placeholder = /^youtube\s+video\s*#\s*([\w-]{11})$/i.exec(title);
  return placeholder && placeholder[1] === videoId ? '' : title;
}
