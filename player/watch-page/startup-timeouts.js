export function resolveWatchStartupTimeouts(bootstrap) {
  const manifestTimeout = Number(bootstrap.manifestRequestTimeoutMs);
  const manifestMs = Number.isFinite(manifestTimeout) && manifestTimeout > 0 ? manifestTimeout : 0;
  // Leave time to buffer the first playable range after the manifest arrives.
  const sourceLoadMs = Math.max(1000, Number(window.__playerLoadTransactionTimeoutMs)
    || Math.max(75_000, manifestMs + 30_000));
  // Keep source recovery bounded by the same startup session.
  const sessionMs = Math.max(1000, Number(window.__visiblePlayerTimeoutMs)
    || Math.max(95_000, sourceLoadMs + 15_000));
  return { manifestMs, sourceLoadMs, sessionMs };
}
