/**
 * Offline evaluation for the Explore recommendation algorithm.
 *
 * For each user with sufficient watch history, holds out the N most recent
 * watches, runs the algorithm on the remaining data, and checks if held-out
 * videos would have been recommended.
 *
 * Usage: pnpm run eval:explore
 */
import db from '../lib/database-provider.js';
import { DEFAULT_EXPLORE_CONFIG } from '../youtube/explore/config.js';
import { buildExploreHoldout, HOLDOUT_COUNT, loadExploreHoldout, MIN_WATCHES } from './explore-holdout.js';

interface UserResult {
  userId: string;
  totalWatches: number;
  hit10: number;
  hit30: number;
  hit60: number;
}

// Accept user IDs as CLI args, or try common patterns
let userIds: string[] = [];
const cliUsers = process.argv.slice(2);
if (cliUsers.length > 0) {
  userIds = cliUsers;
} else {
  // Try to find users by checking who has watch data
  // Without raw SQL access, we check a few common patterns
  const candidates = ['admin', 'user', 'default', 'demo', 'test'];
  for (const uid of candidates) {
    const watches = await db.getAllWatchTimesForUser(uid);
    if (watches.length >= MIN_WATCHES) userIds.push(uid);
  }
  // Also check the subscriptions table for any user IDs
  // Since getSubscriptions requires a userId, try to find via getAllRssCacheForUser pattern
  // For a pragmatic eval, we accept that users must be specified via CLI in multi-user setups
}

if (userIds.length === 0) {
  console.log('Explore Offline Evaluation');
  console.log('==========================');
  console.log(`No users with ${MIN_WATCHES}+ meaningful watches found.`);
  console.log('Usage: pnpm run eval:explore [userId1] [userId2] ...');
  console.log('Tip: Pass user IDs as arguments, or ensure common user IDs (admin, user, default) have watch history.');
  process.exit(0);
}

const results: UserResult[] = [];

for (const userId of userIds) {
  const input = await loadExploreHoldout(userId);
  if (!input) continue;
  const { holdout, totalWatches } = input;
  const holdoutIds = new Set(holdout.map(wt => wt.video_id));

  try {
    const result = await buildExploreHoldout(userId, holdoutIds, DEFAULT_EXPLORE_CONFIG);
    const recommendedIds = result.videos.map(v => v.videoId);

    let hit10 = 0, hit30 = 0, hit60 = 0;
    for (const heldId of holdoutIds) {
      const pos = recommendedIds.indexOf(heldId);
      if (pos !== -1 && pos < 10) hit10++;
      if (pos !== -1 && pos < 30) hit30++;
      if (pos !== -1 && pos < 60) hit60++;
    }
    results.push({ userId, totalWatches, hit10, hit30, hit60 });
  } catch (e) {
    console.error(`Error evaluating user ${userId}:`, e);
  }
}

// Print results
console.log('Explore Offline Evaluation');
console.log('==========================');
console.log(`Users evaluated: ${results.length}  (min ${MIN_WATCHES} meaningful watches)`);
console.log(`Holdout: ${HOLDOUT_COUNT} most recent watches per user`);
console.log('');

for (const r of results) {
  console.log(`User: ${r.userId} (${r.totalWatches} watches)`);
  console.log(`  Hit@10:  ${r.hit10}/${HOLDOUT_COUNT} (${(r.hit10 / HOLDOUT_COUNT * 100).toFixed(1)}%)`);
  console.log(`  Hit@30:  ${r.hit30}/${HOLDOUT_COUNT} (${(r.hit30 / HOLDOUT_COUNT * 100).toFixed(1)}%)`);
  console.log(`  Hit@60:  ${r.hit60}/${HOLDOUT_COUNT} (${(r.hit60 / HOLDOUT_COUNT * 100).toFixed(1)}%)`);
  console.log('');
}

if (results.length > 0) {
  const avgHit10 = results.reduce((s, r) => s + r.hit10, 0) / results.length / HOLDOUT_COUNT * 100;
  const avgHit30 = results.reduce((s, r) => s + r.hit30, 0) / results.length / HOLDOUT_COUNT * 100;
  const avgHit60 = results.reduce((s, r) => s + r.hit60, 0) / results.length / HOLDOUT_COUNT * 100;
  console.log('Aggregate:');
  console.log(`  Hit@10:  ${avgHit10.toFixed(1)}%`);
  console.log(`  Hit@30:  ${avgHit30.toFixed(1)}%`);
  console.log(`  Hit@60:  ${avgHit60.toFixed(1)}%`);
} else {
  console.log('No users met the minimum watch threshold.');
}
await db.close?.();
