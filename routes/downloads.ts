import { Router } from 'express';
import { downloadDatabase as db } from '../lib/database-repositories.js';
import { cleanupVideoDownloads } from './stream/index.js';
import { getThumbnailMetadata } from '../youtube/index.js';
import { buildCursorNavigation, decodeTimestampCursor, encodeTimestampCursor } from '../lib/cursor-pagination.js';
import { createStreamToken, ensureAuth } from '../auth.js';

const router = Router();
router.use(ensureAuth);
const DOWNLOADS_PAGE_SIZE = 40;

// GET /downloads — render page
router.get('/', async (req, res) => {
  await res.flushShell({ activeTab: 'downloads' });
  const token = decodeTimestampCursor(req.query.cursor);
  const direction = token?.direction || 'next';
  const page = await db.getDownloadsCursorPage(DOWNLOADS_PAGE_SIZE, token, direction, req.session.userId);
  const downloads = page.items;
  const streamTokens = Object.fromEntries(downloads.map(download => [
    download.video_id,
    createStreamToken(download.video_id),
  ]));
  const cardMetadata = await getThumbnailMetadata(
    downloads.map(d => d.video_id),
  );
  const navigation = buildCursorNavigation(downloads, page.hasMore, token !== null, direction,
    (item, nextDirection) => encodeTimestampCursor(item.created_at, item.video_id, nextDirection));
  await res.streamContent('downloads', { downloads, cardMetadata, streamTokens, ...navigation });
});

// DELETE /downloads/:videoId — delete files + DB row
router.delete('/:videoId', async (req, res) => {
  const { videoId } = req.params;
  const result = await db.removeDownloadOwner(req.session.userId, videoId);
  if (result === 'missing') return res.status(404).end();
  if (result === 'last') await cleanupVideoDownloads(videoId);
  res.status(204).end();
});

export default router;
