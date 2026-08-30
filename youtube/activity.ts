import { operationalEnvironment } from '../lib/runtime-config.js';
import { feedDatabase as db } from '../lib/database-repositories.js';
import { startSubscriptionFeedRefreshIfDue } from './feed-refresh.js';

const ACTIVITY_LOOKBACK_DAYS = Math.min(90, Math.max(1,
  Number(operationalEnvironment.ACTIVITY_LOOKBACK_DAYS) || 14));
const ACTIVITY_PAGE_SIZE = Math.min(500, Math.max(20,
  Number(operationalEnvironment.ACTIVITY_PAGE_SIZE) || 120));

async function getSubscriptionActivityPage(userId: string) {
  const publishedAfter = new Date(
    Date.now() - ACTIVITY_LOOKBACK_DAYS * 24 * 60 * 60_000,
  ).toISOString();
  const [activities, refresh] = await Promise.all([
    db.getSubscriptionActivitiesForUser(userId, publishedAfter, ACTIVITY_PAGE_SIZE),
    startSubscriptionFeedRefreshIfDue(userId),
  ]);
  return {
    activities,
    refreshing: refresh.status === 'pending',
    lookbackDays: ACTIVITY_LOOKBACK_DAYS,
  };
}

export { getSubscriptionActivityPage };
