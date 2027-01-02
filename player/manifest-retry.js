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

export function manifestPlaybackError(data, retryMs) {
  const error = new Error(data.error || 'No suitable formats found');
  error.serverError = true;
  // Brief queue waits can resolve automatically. A verification challenge
  // or a long backoff should leave the viewer in control of the next try.
  const wait = Number(data.verificationRetrySeconds);
  const verification = Number.isSafeInteger(wait) && wait > 0;
  // A scheduled VOD is distinct from a generic extractor backoff. Require
  // the application retry header and the same bounded delay in its JSON.
  if (!verification && Number.isSafeInteger(data.mediaReadySeconds)
      && data.mediaReadySeconds > 0 && data.mediaReadySeconds <= 30
      && data.mediaReadySeconds * 1000 === retryMs) {
    error.mediaRetryMs = retryMs;
    error.manualRetrySeconds = data.mediaReadySeconds;
    return error;
  }
  if (verification || retryMs > 8000) {
    error.manualRetrySeconds = verification ? wait : Math.ceil(retryMs / 1000);
    return error;
  }
  error.extractionRetryMs = retryMs;
  error.permanent = /live event|Premieres in|not currently live/i.test(error.message);
  if (data.scheduledStart) error.scheduledStart = data.scheduledStart;
  return error;
}
