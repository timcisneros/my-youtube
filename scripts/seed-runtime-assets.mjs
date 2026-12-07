import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const images = process.argv.slice(2);
if (!images.length) throw new Error('Usage: seed-runtime-assets <prior edge image> [older edge images...]');

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const imagePublicDir = '/srv/my-youtube/public';
const manifestName = 'assets-manifest.json';
const assetPattern = /^assets\/[0-9a-f]{16}\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const revisions = new Map();
const requiredAssets = new Set();

for (const image of images) {
  const archive = mkdtempSync(path.join(tmpdir(), 'my-youtube-runtime-assets-'));
  let container;
  try {
    container = execFileSync('docker', ['create', image], { encoding: 'utf8' }).trim();
    execFileSync('docker', ['cp', `${container}:${imagePublicDir}/${manifestName}`, archive]);
    execFileSync('docker', ['cp', `${container}:${imagePublicDir}/assets`, archive]);

    const manifest = JSON.parse(readFileSync(path.join(archive, manifestName), 'utf8'));
    const current = manifest.revisions?.[0];
    if (!current || current.revision !== manifest.current) throw new Error(`Image ${image} has no current runtime asset revision`);

    for (const { revision, files } of manifest.revisions) {
      if (!/^[0-9a-f]{16}$/.test(revision) || !Array.isArray(files) || !files.length) {
        throw new Error(`Invalid runtime asset revision in ${image}`);
      }
      for (const file of files) {
        if (!assetPattern.test(file) || !lstatSync(path.join(archive, file)).isFile()) {
          throw new Error(`Invalid runtime asset in ${image}: ${file}`);
        }
      }
      if (revisions.has(revision)) continue;

      for (const file of files) {
        const destination = path.join(publicDir, file);
        mkdirSync(path.dirname(destination), { recursive: true });
        copyFileSync(path.join(archive, file), destination);
      }
      revisions.set(revision, { revision, files });
    }

    for (const file of current.files) {
      if (!file.endsWith('.br') && !file.endsWith('.gz')) requiredAssets.add(file);
    }
  } finally {
    try {
      if (container) execFileSync('docker', ['rm', container]);
    } finally {
      rmSync(archive, { recursive: true, force: true });
    }
  }
}

writeFileSync(path.join(publicDir, manifestName), JSON.stringify({
  current: revisions.keys().next().value,
  revisions: [...revisions.values()],
}, null, 2) + '\n');
// The release job uses these paths to verify that the previous release is still served.
console.log([...requiredAssets].join(' '));
