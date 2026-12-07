var AbrController = window.PlayerAbrController;
if (!AbrController) throw new Error('player-abr-controller-missing');

var BUFFER_AHEAD = 30;
var BUFFER_BEHIND = 60;
var MIN_BUFFER_AHEAD = 12;
var ABR_SWITCH_COOLDOWN_MS = 4000;
var ABR_DOWNGRADE_BUFFER = AbrController.constants.downgradeBuffer;
var DEFAULT_TIME_TO_FIRST_BYTE_MS = AbrController.constants.defaultTimeToFirstByteMs;
var FRAME_SAMPLE_INTERVAL_MS = 2000;
var FRAME_DROP_RATIO_THRESHOLD = 0.08;
var FRAME_DROP_MIN_COUNT = 6;
var LIVE_TARGET_LATENCY = 6;

// Regular DASH through the application proxy needs enough published media
// for at least two typical live segments. Honoring a shorter MPD suggestion
// left only one segment of runway, so ordinary CDN jitter caused repeated
// edge underruns even on otherwise fast connections.
var DASH_STABLE_TARGET_LATENCY = 12;
var LIVE_MAX_LATENCY = 18;
var LIVE_BUFFER_AHEAD = 30;
var LIVE_BUFFER_BEHIND = 8;
var LOW_LATENCY_BUFFER_AHEAD = 4;
var MAX_GAP_JUMP = 0.75;
var STARTUP_BUFFER_GOAL = 4;
var MAX_CONCURRENT_MEDIA_REQUESTS = 3;
var DEFAULT_BANDWIDTH_ESTIMATE = AbrController.constants.defaultBandwidthEstimate;
var SOURCEBUFFER_WATCHDOG_MS = 1200;
var SEGMENT_BUSY_WATCHDOG_MS = 2500;
var MAX_NETWORK_HOLD_CYCLES = 2;
var MANIFEST_REQUEST_TIMEOUT_MS = 120000;

// Googlevideo commonly throttle-holds the first byte of a fresh URL set for
// ~20-25s before delivering. Requests that are mid-hold are alive, not dead;
// timing out under the hold guarantees every retry hits the same wall.
var SEGMENT_REQUEST_TIMEOUT_MS = 35000;
var AUX_REQUEST_TIMEOUT_MS = 15000;
var STARTUP_STALL_RECOVERY_MS = 8000;
var PLAYBACK_STALL_RECOVERY_MS = 14000;
var LIVE_PLAYBACK_STALL_RECOVERY_MS = 3000;

// Refills and SourceBuffer rebuilds need enough time to produce real media
// progress. The watchdog must not race them or act as a second ABR owner.
var STALL_REFILL_VERIFICATION_MS = 2500;
var STALL_REBUILD_VERIFICATION_MS = 5000;
var STARTUP_READY_TIMEOUT_MS = 30000;
var BUFFERED_SEEK_PADDING = 0.05;
var TS_STARTUP_ALIGNMENT_MIN_GAP = 0.1;
var DYNAMIC_TEMPLATE_SEGMENT_LIMIT = 360;
var RECOVERY_STABLE_RESET_MS = 30000;
var MAX_SOURCE_FAILOVER_ATTEMPTS = 3;
var MAX_RECOVERY_TRACE_ENTRIES = 40;

// Server-side URL healing (cache purge + re-extraction after upstream
// signed URLs die) takes seconds. A single immediate manifest refresh can
// therefore receive the same doomed manifest; one bounded regrouped refresh
// per storm rides out that window before append-failure escalation begins.
var DASH_MEDIA_REGROUP_DELAY_MS = 2000;
var DASH_MEDIA_REGROUP_MAX_ATTEMPTS = 2;

var automaticAbrSwitchHasRunway = AbrController.automaticSwitchHasRunway;
var abrUpgradeIsSafe = AbrController.upgradeIsSafe;

var effectiveBandwidthEstimate = AbrController.effectiveBandwidthEstimate;

export {
  ABR_DOWNGRADE_BUFFER,
  ABR_SWITCH_COOLDOWN_MS,
  AbrController,
  abrUpgradeIsSafe,
  automaticAbrSwitchHasRunway,
  AUX_REQUEST_TIMEOUT_MS,
  BUFFER_AHEAD,
  BUFFER_BEHIND,
  BUFFERED_SEEK_PADDING,
  DASH_MEDIA_REGROUP_DELAY_MS,
  DASH_MEDIA_REGROUP_MAX_ATTEMPTS,
  DASH_STABLE_TARGET_LATENCY,
  DEFAULT_BANDWIDTH_ESTIMATE,
  DEFAULT_TIME_TO_FIRST_BYTE_MS,
  DYNAMIC_TEMPLATE_SEGMENT_LIMIT,
  effectiveBandwidthEstimate,
  FRAME_DROP_MIN_COUNT,
  FRAME_DROP_RATIO_THRESHOLD,
  FRAME_SAMPLE_INTERVAL_MS,
  LIVE_BUFFER_AHEAD,
  LIVE_BUFFER_BEHIND,
  LIVE_MAX_LATENCY,
  LIVE_PLAYBACK_STALL_RECOVERY_MS,
  LIVE_TARGET_LATENCY,
  LOW_LATENCY_BUFFER_AHEAD,
  MANIFEST_REQUEST_TIMEOUT_MS,
  MAX_CONCURRENT_MEDIA_REQUESTS,
  MAX_GAP_JUMP,
  MAX_NETWORK_HOLD_CYCLES,
  MAX_RECOVERY_TRACE_ENTRIES,
  MAX_SOURCE_FAILOVER_ATTEMPTS,
  MIN_BUFFER_AHEAD,
  PLAYBACK_STALL_RECOVERY_MS,
  RECOVERY_STABLE_RESET_MS,
  SEGMENT_BUSY_WATCHDOG_MS,
  SEGMENT_REQUEST_TIMEOUT_MS,
  SOURCEBUFFER_WATCHDOG_MS,
  STALL_REBUILD_VERIFICATION_MS,
  STALL_REFILL_VERIFICATION_MS,
  STARTUP_BUFFER_GOAL,
  STARTUP_READY_TIMEOUT_MS,
  STARTUP_STALL_RECOVERY_MS,
  TS_STARTUP_ALIGNMENT_MIN_GAP,
};
