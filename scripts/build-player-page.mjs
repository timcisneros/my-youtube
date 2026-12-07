import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from 'node:zlib';
import { buildSync, transformSync } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const playerPageEntry = 'player/player-page.js';
const outputPath = path.join(root, 'public', 'player-page.js');
const minOutputPath = path.join(root, 'public', 'player-page.min.js');
const nativeEntry = 'player/native-player-engine.js';
const nativeOutputPath = path.join(root, 'public', 'native-player-engine.js');
const nativeMinOutputPath = path.join(root, 'public', 'native-player-engine.min.js');
const telemetryOutputPath = path.join(root, 'public', 'player-telemetry.js');
const telemetryMinOutputPath = path.join(root, 'public', 'player-telemetry.min.js');
const appPath = path.join(root, 'public', 'app.js');
const liveChatWorkerPath = path.join(root, 'public', 'live-chat-worker.js');
const idbHelpersPath = path.join(root, 'public', 'idb-helpers.js');
const playerRuntimeRegistryPath = path.join(root, 'public', 'player-runtime-registry.js');
const playbackSessionPath = path.join(root, 'public', 'playback-session.js');
const playerRuntimePath = path.join(root, 'public', 'player-runtime.js');
const playerRecoveryCoordinatorPath = path.join(root, 'public', 'player-recovery-coordinator.js');
const playerAbrControllerPath = path.join(root, 'public', 'player-abr-controller.js');
const swRegisterPath = path.join(root, 'public', 'sw-register.js');
const embedPlayerPath = path.join(root, 'public', 'embed-player.js');
const embedStylesPath = path.join(root, 'public', 'embed-player.css');
const stylePath = path.join(root, 'public', 'style.css');
const serviceWorkerPath = path.join(root, 'public', 'sw.js');
const serviceWorkerMediaPolicyPath = path.join(root, 'public', 'sw-media-policy.js');
const addressedAssetsDirectory = path.join(root, 'public', 'assets');
const addressedAssetsManifestPath = path.join(root, 'public', 'assets-manifest.json');
const retainedAssetRevisionCount = 3;

function minify(source, sourcefile) {
  return transformSync(source, {
    loader: 'js',
    minify: true,
    target: 'es2020',
    legalComments: 'none',
    sourcefile,
  }).code;
}

function bundleClassicScript(entry) {
  return buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    legalComments: 'none',
    write: false,
    banner: { js: `/* Generated from ${entry} by pnpm run build:player-page. */` },
  }).outputFiles[0].text;
}

// Keep the classic-script URLs for streaming navigation and offline caches.
// Each module graph shares one versioned download and execution order.
const output = bundleClassicScript(playerPageEntry);
const minOutput = minify(output, 'player-page.js');
const nativeOutput = bundleClassicScript(nativeEntry);
const telemetryOutput = fs.readFileSync(telemetryOutputPath, 'utf8');
const telemetryMinOutput = minify(telemetryOutput, 'player-telemetry.js');
const nativeMinOutput = minify(nativeOutput, 'native-player-engine.js');
const generatedAssets = new Map([
  [outputPath, Buffer.from(output)],
  [minOutputPath, Buffer.from(minOutput)],
  [nativeOutputPath, Buffer.from(nativeOutput)],
  [nativeMinOutputPath, Buffer.from(nativeMinOutput)],
  [telemetryOutputPath, Buffer.from(telemetryOutput)],
  [telemetryMinOutputPath, Buffer.from(telemetryMinOutput)],
  [appPath, fs.readFileSync(appPath)],
  [liveChatWorkerPath, fs.readFileSync(liveChatWorkerPath)],
  [idbHelpersPath, fs.readFileSync(idbHelpersPath)],
  [playerRuntimeRegistryPath, fs.readFileSync(playerRuntimeRegistryPath)],
  [playbackSessionPath, fs.readFileSync(playbackSessionPath)],
  [playerRuntimePath, fs.readFileSync(playerRuntimePath)],
  [playerRecoveryCoordinatorPath, fs.readFileSync(playerRecoveryCoordinatorPath)],
  [playerAbrControllerPath, fs.readFileSync(playerAbrControllerPath)],
  [swRegisterPath, fs.readFileSync(swRegisterPath)],
  [embedPlayerPath, fs.readFileSync(embedPlayerPath)],
  [embedStylesPath, fs.readFileSync(embedStylesPath)],
  [stylePath, fs.readFileSync(stylePath)],
  [serviceWorkerMediaPolicyPath, fs.readFileSync(serviceWorkerMediaPolicyPath)],
]);

function versionedAssetUrl(assetPath, contents) {
  const version = createHash('sha256').update(contents).digest('hex').slice(0, 16);
  return `/assets/${version}/${path.basename(assetPath)}`;
}

const assetUrlEntries = {
  idbHelpers: versionedAssetUrl(idbHelpersPath, generatedAssets.get(idbHelpersPath)),
  playerRuntimeRegistry: versionedAssetUrl(playerRuntimeRegistryPath, generatedAssets.get(playerRuntimeRegistryPath)),
  playbackSession: versionedAssetUrl(playbackSessionPath, generatedAssets.get(playbackSessionPath)),
  playerRuntime: versionedAssetUrl(playerRuntimePath, generatedAssets.get(playerRuntimePath)),
  playerRecoveryCoordinator: versionedAssetUrl(playerRecoveryCoordinatorPath, generatedAssets.get(playerRecoveryCoordinatorPath)),
  playerAbrController: versionedAssetUrl(playerAbrControllerPath, generatedAssets.get(playerAbrControllerPath)),
  app: versionedAssetUrl(appPath, generatedAssets.get(appPath)),
  liveChatWorker: versionedAssetUrl(liveChatWorkerPath, generatedAssets.get(liveChatWorkerPath)),
  style: versionedAssetUrl(stylePath, generatedAssets.get(stylePath)),
  serviceWorkerMediaPolicy: versionedAssetUrl(serviceWorkerMediaPolicyPath, generatedAssets.get(serviceWorkerMediaPolicyPath)),
  nativePlayer: versionedAssetUrl(nativeMinOutputPath, generatedAssets.get(nativeMinOutputPath)),
  playerTelemetry: versionedAssetUrl(telemetryMinOutputPath, generatedAssets.get(telemetryMinOutputPath)),
  playerPage: versionedAssetUrl(minOutputPath, generatedAssets.get(minOutputPath)),
};
const assetRevision = createHash('sha256')
  .update(Object.values(assetUrlEntries).join('\n'))
  .digest('hex')
  .slice(0, 16);
const runtimeAssetUrls = { ...assetUrlEntries, revision: assetRevision };
const serviceWorkerSource = fs.readFileSync(serviceWorkerPath, 'utf8');
const serviceWorkerOutput = serviceWorkerSource.replace(
  /\/\/ RUNTIME_ASSET_URLS_START\n[\s\S]*?\n\/\/ RUNTIME_ASSET_URLS_END/,
  `// RUNTIME_ASSET_URLS_START\nvar RUNTIME_ASSET_URLS = ${JSON.stringify(runtimeAssetUrls)};\n// RUNTIME_ASSET_URLS_END`,
);
if (serviceWorkerOutput === serviceWorkerSource && serviceWorkerSource.includes('"revision":"build"')) {
  throw new Error('Could not update service worker runtime asset URLs');
}

function compressedVersions(buffer) {
  return {
    br: brotliCompressSync(buffer, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      },
    }),
    gz: gzipSync(buffer, { level: 9 }),
  };
}

const compressedAssets = new Map();
const addressedAssets = new Map();
for (const [assetPath, contents] of generatedAssets) {
  const compressed = compressedVersions(contents);
  compressedAssets.set(`${assetPath}.br`, compressed.br);
  compressedAssets.set(`${assetPath}.gz`, compressed.gz);
  const version = createHash('sha256').update(contents).digest('hex').slice(0, 16);
  const addressedPath = path.join(addressedAssetsDirectory, version, path.basename(assetPath));
  addressedAssets.set(addressedPath, contents);
  addressedAssets.set(`${addressedPath}.br`, compressed.br);
  addressedAssets.set(`${addressedPath}.gz`, compressed.gz);
}

function readAddressedAssetsManifest() {
  try {
    const parsed = JSON.parse(fs.readFileSync(addressedAssetsManifestPath, 'utf8'));
    return Array.isArray(parsed.revisions) ? parsed.revisions : [];
  } catch {
    return [];
  }
}

const currentAddressedFiles = [...addressedAssets.keys()]
  .map(assetPath => path.relative(path.join(root, 'public'), assetPath).split(path.sep).join('/'))
  .sort();
const retainedRevisions = [
  { revision: assetRevision, files: currentAddressedFiles },
  ...readAddressedAssetsManifest().filter(entry => (
    entry && entry.revision !== assetRevision && Array.isArray(entry.files)
    && entry.files.every(file => fs.existsSync(path.join(root, 'public', file)))
  )),
].slice(0, retainedAssetRevisionCount);
const addressedAssetsManifest = `${JSON.stringify({
  current: assetRevision,
  revisions: retainedRevisions,
}, null, 2)}\n`;
const retainedAddressedFiles = new Set(retainedRevisions.flatMap(entry => entry.files));

function pruneUnretainedAddressedAssets(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      pruneUnretainedAddressedAssets(entryPath);
      if (fs.readdirSync(entryPath).length === 0) fs.rmdirSync(entryPath);
      continue;
    }
    const relative = path.relative(path.join(root, 'public'), entryPath).split(path.sep).join('/');
    if (!retainedAddressedFiles.has(relative)) fs.rmSync(entryPath, { force: true });
  }
}

if (process.argv.includes('--check')) {
  const currentOutput = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : '';
  const currentMin = fs.existsSync(minOutputPath) ? fs.readFileSync(minOutputPath, 'utf8') : '';
  const currentNative = fs.existsSync(nativeOutputPath) ? fs.readFileSync(nativeOutputPath, 'utf8') : '';
  const currentNativeMin = fs.existsSync(nativeMinOutputPath) ? fs.readFileSync(nativeMinOutputPath, 'utf8') : '';
  const currentTelemetry = fs.existsSync(telemetryOutputPath) ? fs.readFileSync(telemetryOutputPath, 'utf8') : '';
  const currentTelemetryMin = fs.existsSync(telemetryMinOutputPath) ? fs.readFileSync(telemetryMinOutputPath, 'utf8') : '';
  const currentServiceWorker = fs.existsSync(serviceWorkerPath) ? fs.readFileSync(serviceWorkerPath, 'utf8') : '';
  // zlib and Brotli output can change between the supported Node releases even
  // when the payload is identical. Validate the committed compressed payloads,
  // not implementation-specific encoder bytes.
  const compressedFileContains = (assetPath, contents, decompress) => {
    if (!fs.existsSync(assetPath)) return false;
    try {
      return decompress(fs.readFileSync(assetPath)).equals(contents);
    } catch {
      return false;
    }
  };
  const compressedAssetsCurrent = [...generatedAssets].every(([assetPath, contents]) => (
    compressedFileContains(`${assetPath}.br`, contents, brotliDecompressSync)
      && compressedFileContains(`${assetPath}.gz`, contents, gunzipSync)
  ));

  // Content-addressed assets are a generated, gitignored deployment cache. A
  // clean checkout legitimately has none; if a local cache is present, require
  // the complete current revision and validate its logical contents.
  const addressedAssetsPresent = [...addressedAssets.keys()].some(assetPath => fs.existsSync(assetPath));
  const addressedAssetsCurrent = !addressedAssetsPresent || [...addressedAssets].every(([assetPath, contents]) => {
    if (!fs.existsSync(assetPath)) return false;
    if (assetPath.endsWith('.br')) {
      return compressedFileContains(assetPath, addressedAssets.get(assetPath.slice(0, -3)), brotliDecompressSync);
    }
    if (assetPath.endsWith('.gz')) {
      return compressedFileContains(assetPath, addressedAssets.get(assetPath.slice(0, -3)), gunzipSync);
    }
    return fs.readFileSync(assetPath).equals(contents);
  });
  let addressedAssetsManifestCurrent = false;
  try {
    const manifest = JSON.parse(fs.readFileSync(addressedAssetsManifestPath, 'utf8'));
    const currentRevision = Array.isArray(manifest.revisions)
      ? manifest.revisions.find(entry => entry && entry.revision === assetRevision)
      : null;
    addressedAssetsManifestCurrent = manifest.current === assetRevision
      && !!currentRevision
      && JSON.stringify(currentRevision.files) === JSON.stringify(currentAddressedFiles);
  } catch {}
  if (currentOutput !== output || currentMin !== minOutput
    || currentNative !== nativeOutput || currentNativeMin !== nativeMinOutput
    || currentTelemetry !== telemetryOutput || currentTelemetryMin !== telemetryMinOutput
    || currentServiceWorker !== serviceWorkerOutput || !compressedAssetsCurrent
    || !addressedAssetsCurrent || !addressedAssetsManifestCurrent) {
    console.error('Generated player assets are stale; run pnpm run build:player-page');
    process.exitCode = 1;
  }
} else {
  fs.writeFileSync(outputPath, output);
  fs.writeFileSync(minOutputPath, minOutput);
  fs.writeFileSync(nativeOutputPath, nativeOutput);
  fs.writeFileSync(nativeMinOutputPath, nativeMinOutput);
  fs.writeFileSync(telemetryOutputPath, telemetryOutput);
  fs.writeFileSync(telemetryMinOutputPath, telemetryMinOutput);
  fs.writeFileSync(serviceWorkerPath, serviceWorkerOutput);
  for (const [assetPath, contents] of compressedAssets) fs.writeFileSync(assetPath, contents);
  for (const [assetPath, contents] of addressedAssets) {
    fs.mkdirSync(path.dirname(assetPath), { recursive: true });
    fs.writeFileSync(assetPath, contents);
  }
  fs.writeFileSync(addressedAssetsManifestPath, addressedAssetsManifest);
  pruneUnretainedAddressedAssets(addressedAssetsDirectory);
}
