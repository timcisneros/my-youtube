import express, { type Express } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { sourcePath } from '../project-paths.js';
import { runtimeAssetUrl, runtimeAssetVersion } from '../runtime-assets.js';

const publicDirectory = sourcePath('public');
const precompressedPublicAssets = new Set([
  'app.js',
  'live-chat-worker.js',
  'idb-helpers.js',
  'player-runtime-registry.js',
  'playback-session.js',
  'player-runtime.js',
  'player-recovery-coordinator.js',
  'player-abr-controller.js',
  'sw-media-policy.js',
  'native-player-engine.js',
  'native-player-engine.min.js',
  'player-telemetry.js',
  'player-telemetry.min.js',
  'player-page.js',
  'player-page.min.js',
  'style.css',
]);

function setPublicAssetCacheHeaders(res: express.Response, runtimeAsset: string, requestUrl: string) {
  if (/^\/assets\/[a-f0-9]{16}\//.test(requestUrl)
    || /[?&]v=[A-Za-z0-9_-]+(?:&|$)/.test(requestUrl)) {
    // Versioned runtime URLs are deployment-atomic and safe to reuse across
    // full watch navigations without an extra validation round trip.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (runtimeAsset === 'style.css') {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }
}

function mountVersionedPublicAssets(app: Express) {
  const availablePrecompressedAssets = new Map<string, Map<string, string>>();
  for (const runtimeAsset of precompressedPublicAssets) {
    const variants = new Map<string, string>();
    const sourcePath = path.join(publicDirectory, runtimeAsset);
    const sourceContents = fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath) : null;
    const brotliPath = path.join(publicDirectory, runtimeAsset + '.br');
    const gzipPath = path.join(publicDirectory, runtimeAsset + '.gz');
    const registerVariant = (encoding: 'br' | 'gzip', variantPath: string) => {
      if (!sourceContents || !fs.existsSync(variantPath)) return;
      try {
        const compressed = fs.readFileSync(variantPath);
        const decompressed = encoding === 'br' ? brotliDecompressSync(compressed) : gunzipSync(compressed);
        if (decompressed.equals(sourceContents)) {
          variants.set(encoding, variantPath);
        } else {
          console.warn(`[assets] ignoring stale ${path.basename(variantPath)}; rebuild runtime assets`);
        }
      } catch (error) {
        console.warn(`[assets] ignoring unreadable ${path.basename(variantPath)}:`, (error as Error).message);
      }
    };
    registerVariant('br', brotliPath);
    registerVariant('gzip', gzipPath);
    if (variants.size > 0) availablePrecompressedAssets.set(runtimeAsset, variants);
  }

  const verifiedAddressedAssets = new Map<string, boolean>();
  function verifyAddressedAsset(assetPath: string, requestedVersion: string) {
    const cacheKey = `${assetPath}:${requestedVersion}`;
    const cached = verifiedAddressedAssets.get(cacheKey);
    if (cached !== undefined) return cached;
    let verified = false;
    try {
      const contents = fs.readFileSync(assetPath);
      verified = createHash('sha256').update(contents).digest('hex').slice(0, 16) === requestedVersion;
    } catch {
      verified = false;
    }
    verifiedAddressedAssets.set(cacheKey, verified);
    return verified;
  }

  // Runtime documents reference immutable, content-addressed paths. Retained
  // revisions live under public/assets so a browser that loaded the previous
  // document can finish loading its matching runtime during a rolling release.
  // Validate the base bytes once per process before trusting the build-produced
  // compressed siblings.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const match = req.path.match(/^\/assets\/([a-f0-9]{16})\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
    if (!match) return next();
    const [, requestedVersion, runtimeAsset] = match;
    const addressedPath = path.join(publicDirectory, 'assets', requestedVersion, runtimeAsset);
    if (!fs.existsSync(addressedPath) || !fs.statSync(addressedPath).isFile()
      || !verifyAddressedAsset(addressedPath, requestedVersion)) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Runtime-Asset-Generation', 'unavailable');
      return res.status(404).end('Runtime asset generation unavailable');
    }
    const acceptedEncoding = String(req.headers['accept-encoding'] || '');
    const variants = new Map<string, string>();
    if (fs.existsSync(`${addressedPath}.br`)) variants.set('br', `${addressedPath}.br`);
    if (fs.existsSync(`${addressedPath}.gz`)) variants.set('gzip', `${addressedPath}.gz`);
    const encoding = acceptedEncoding.includes('br') && variants.has('br')
      ? 'br'
      : acceptedEncoding.includes('gzip') && variants.has('gzip') ? 'gzip' : '';
    res.type(runtimeAsset);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Runtime-Asset-Generation', requestedVersion);
    if (encoding) {
      res.setHeader('Content-Encoding', encoding);
      res.vary('Accept-Encoding');
    }
    return res.sendFile(encoding ? variants.get(encoding)! : addressedPath, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });

  // A content-addressed URL must never return bytes from a different generation.
  // Besides poisoning an immutable browser cache, doing so can combine an older
  // watch document with a newer page adapter or media engine. Redirect stale
  // generation URLs to the canonical current asset before either the compressed
  // or ordinary static-file path handles the request.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const runtimeAsset = path.posix.basename(req.path);
    if (req.path !== `/${runtimeAsset}` || !precompressedPublicAssets.has(runtimeAsset)) return next();
    const requestedVersion = typeof req.query.v === 'string' ? req.query.v : '';
    if (!requestedVersion) return next();
    const currentVersion = runtimeAssetVersion(runtimeAsset);
    if (requestedVersion === currentVersion) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Runtime-Asset-Generation', 'stale');
    return res.redirect(307, runtimeAssetUrl(runtimeAsset));
  });

  // Serve build-time Brotli/gzip files without spending event-loop time
  // recompressing large player bundles on each worker.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const runtimeAsset = path.posix.basename(req.path);
    if (req.path !== `/${runtimeAsset}` || !precompressedPublicAssets.has(runtimeAsset)) return next();
    const acceptedEncoding = String(req.headers['accept-encoding'] || '');
    const variants = availablePrecompressedAssets.get(runtimeAsset);
    const encoding = acceptedEncoding.includes('br') && variants?.has('br')
      ? 'br'
      : acceptedEncoding.includes('gzip') && variants?.has('gzip') ? 'gzip' : '';
    if (!encoding) return next();
    const selectedPath = variants!.get(encoding)!;
    res.type(runtimeAsset);
    res.setHeader('Content-Encoding', encoding);
    res.vary('Accept-Encoding');
    setPublicAssetCacheHeaders(res, runtimeAsset, req.originalUrl);
    return res.sendFile(selectedPath, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });
}

function mountStaticPublicAssets(app: Express) {
  app.use(express.static(publicDirectory, {
    maxAge: '1d',
    setHeaders(res, filePath) {
      const runtimeAsset = path.basename(filePath);
      if (runtimeAsset === 'sw.js'
        || runtimeAsset === 'app.js'
        || runtimeAsset === 'live-chat-worker.js'
        || runtimeAsset === 'native-player-engine.js'
        || runtimeAsset === 'native-player-engine.min.js'
        || runtimeAsset === 'player-telemetry.js'
        || runtimeAsset === 'player-telemetry.min.js'
        || runtimeAsset === 'player-page.js'
        || runtimeAsset === 'player-page.min.js'
        || runtimeAsset === 'embed-player.js'
        || runtimeAsset === 'embed-player.css'
        || runtimeAsset === 'idb-helpers.js'
        || runtimeAsset === 'player-runtime-registry.js'
        || runtimeAsset === 'playback-session.js'
        || runtimeAsset === 'player-runtime.js'
        || runtimeAsset === 'player-recovery-coordinator.js'
        || runtimeAsset === 'player-abr-controller.js'
        || runtimeAsset === 'sw-register.js'
        || runtimeAsset === 'style.css') {
        setPublicAssetCacheHeaders(res, runtimeAsset, res.req?.originalUrl || '');
      }
    },
  }));
}

export { mountStaticPublicAssets, mountVersionedPublicAssets };
