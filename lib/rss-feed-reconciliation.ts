import type { RSSData, RSSFeedReconciliation } from '../types.js';

type RSSFeedReconciliationPlan = {
  complete: boolean;
  oldestPublishedAt: string;
  currentVideoIds: string[];
};

function buildRssFeedReconciliationPlan(
  items: RSSData['items'],
  reconciliation?: RSSFeedReconciliation,
): RSSFeedReconciliationPlan | null {
  if (!reconciliation) return null;
  const datedItems = items
    .map(item => ({ item, time: Date.parse(item.publishedAt || '') }))
    .filter(entry => Number.isFinite(entry.time));
  const oldest = datedItems.reduce((selected, entry) => (
    selected === null || entry.time < selected.time ? entry : selected
  ), null as { item: RSSData['items'][number]; time: number } | null);

  // A capped response proves only the window it returned. If every date was
  // malformed, retain old rows instead of turning parse damage into deletes.
  if (!reconciliation.complete && !oldest) return null;
  return {
    complete: reconciliation.complete,
    oldestPublishedAt: oldest?.item.publishedAt || '',
    currentVideoIds: items.map(item => item.videoId),
  };
}

export { buildRssFeedReconciliationPlan };
export type { RSSFeedReconciliationPlan };
