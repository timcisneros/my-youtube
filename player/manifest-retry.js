// Only application extraction responses carry this header. A gateway or
// service worker can also return 503 when the application is unreachable.
export function manifestExtractionRetryMs(response) {
  if (response.status !== 503) return null;
  const header = name => response.headers.get
    ? response.headers.get(name)
    : response.headers[name];
  if (header('x-stream-extraction-retry') !== '1') return null;
  const seconds = Number(header('retry-after'));
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 30 ? seconds * 1000 : 0;
}
