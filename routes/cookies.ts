/**
 * Cookie management routes — browser detection, refresh, upload.
 */
import { Router } from 'express';
import express from 'express';
import { promises as fs } from 'fs';
import { exportCookies, rankBrowserSpecsForRequest } from './subscriptions-api.js';
import { availableBrowsers, refreshCookiesFile } from '../ytdlp.js';
import { requireYouTubeCookieOperator } from '../lib/cookie-operator.js';
import { acquireLock, releaseLock, renewLock } from '../lib/cache.js';
import { withYtdlpSlot } from './stream/shared.js';
import { cookieFilePath, saveCookieFile, youtubeCookieFile } from '../lib/cookie-file.js';

const router = Router();
router.use(requireYouTubeCookieOperator);

const ALLOWED_BROWSERS = ['firefox','chrome','chromium','brave','edge','opera','vivaldi'];

function browserBase(browserSpec: string): string {
  return browserSpec.split(':', 1)[0].split('+', 1)[0].toLowerCase();
}

// Available browsers for cookie extraction
router.get('/browsers', async (_req, res) => {
  res.json(await availableBrowsers());
});

// Auto-refresh cookies from best available browser (used by player retry)
router.post('/refresh-auto', async (_req, res) => {
  try {
    await refreshCookiesFile({ withSlot: withYtdlpSlot });
    res.json({ ok: true });
  } catch (e: unknown) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Refresh yt-dlp cookies from browser
router.post('/refresh', async (req, res) => {
  const browser = typeof req.body?.browser === 'string' ? req.body.browser : '';
  const available = await availableBrowsers();
  let candidates: string[];
  if (browser) {
    if (!ALLOWED_BROWSERS.includes(browserBase(browser))) {
      return res.status(400).json({ error: 'Invalid browser. Allowed: ' + ALLOWED_BROWSERS.join(', ') });
    }
    if (!available.includes(browser)) {
      return res.status(400).json({ error: browser + ' cookies not found. Available: ' + (available.join(', ') || 'none') });
    }
    candidates = [browser];
  } else {
    candidates = rankBrowserSpecsForRequest(req, available);
    if (candidates.length === 0) return res.status(400).json({ error: 'No browser cookies found' });
  }
  let tempPath: string | undefined;
  const lockKey = 'cookie-file-refresh';
  const lockToken = await acquireLock(lockKey, 45_000, 'required');
  if (!lockToken) return res.status(409).json({ error: 'Cookie refresh already in progress' });
  const renewTimer = setInterval(() => {
    void renewLock(lockKey, lockToken, 45_000);
  }, 15_000);
  renewTimer.unref?.();
  try {
    let lastError: Error | null = null;
    for (const candidate of candidates) {
      try {
        tempPath = await withYtdlpSlot(() => exportCookies(candidate), { priority: 'background' });
        break;
      } catch (e: unknown) {
        lastError = e instanceof Error ? e : new Error(String(e));
      }
    }
    if (!tempPath) throw lastError || new Error('No browser cookies found');
    await saveCookieFile(await fs.readFile(tempPath, 'utf8'));
    res.json({ ok: true });
  } catch (e: unknown) {
    console.error('Cookie refresh error:', (e as Error).message);
    res.status(500).json({ error: (e as Error).message });
  } finally {
    clearInterval(renewTimer);
    if (tempPath) await fs.rm(tempPath, { force: true }).catch(() => {});
    await releaseLock(lockKey, lockToken);
  }
});

// Upload cookies.txt for yt-dlp
router.post('/upload', express.text({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const text = youtubeCookieFile(req.body);
  if (!text) {
    return res.status(400).json({ error: 'Invalid cookies.txt — must contain youtube.com cookies' });
  }
  await saveCookieFile(text);
  res.json({ ok: true });
});

// Export the saved cookies.txt (Netscape format used by yt-dlp)
router.get('/export', async (_req, res) => {
  const cookiesPath = cookieFilePath();
  try {
    const stat = await fs.stat(cookiesPath);
    if (!stat.isFile() || stat.size === 0) {
      return res.status(404).json({ error: 'No saved cookies yet \u2014 upload or paste cookies.txt first' });
    }
    const contents = await fs.readFile(cookiesPath);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="cookies.txt"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(contents);
  } catch (e: unknown) {
    res.status(404).json({ error: 'No saved cookies yet \u2014 upload or paste cookies.txt first' });
  }
});

export default router;
