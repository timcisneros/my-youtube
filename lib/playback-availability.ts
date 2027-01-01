import { incrementMetric } from './performance-metrics.js';

type Session = 'guest' | 'configured';
// Guest requests share one identity, even when they use different extractors.
// A guest challenge must leave the configured account available and vice versa.
const pausedUntil = { guest: 0, configured: 0 };
const VERIFICATION_PAUSE_MS = 60_000;

export function verificationDeadline(session?: Session) {
  const end = session ? pausedUntil[session] : Math.max(pausedUntil.guest, pausedUntil.configured);
  return end > Date.now() ? end : 0;
}

export function pauseForVerification(session: Session) {
  incrementMetric('playback_player_rejections_total', { session, reason: 'verification' });
  if (!verificationDeadline(session)) {
    pausedUntil[session] = Date.now() + VERIFICATION_PAUSE_MS;
    incrementMetric('playback_verification_pauses_total', { session });
  }
}

export function recordPlayerRejection(session: Session, message: string) {
  const challenge = /confirm (?:you(?:['’]re| are) )?not a bot|verify (?:that )?you are human/i.test(message);
  if (challenge) {
    pauseForVerification(session);
    return true;
  }
  const reason = /login_required|sign in to confirm|authentication required/i.test(message) ? 'login'
    : /\b403\b/.test(message) ? 'forbidden' : '';
  if (reason) incrementMetric('playback_player_rejections_total', { session, reason });
  return false;
}

// A media URL rejected by the CDN is a reason to renew that generation,
// never evidence of a login challenge. Keep status codes out of auth metrics.
export function recordMediaRejection(status: number) {
  incrementMetric('playback_media_rejections_total', { status });
}
