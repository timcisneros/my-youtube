import { operationalEnvironment } from './runtime-config.js';
import path from 'node:path';

// This module lives at lib/project-paths.ts in source mode and
// dist/lib/project-paths.js after compilation. Anchor mutable/runtime paths to
// the project root so both layouts share data, views, and public assets.
const inferredProjectRoot = import.meta.url.endsWith('.ts')
  ? path.resolve(import.meta.dirname, '..')
  : path.resolve(import.meta.dirname, '..', '..');
const projectRoot = operationalEnvironment.APP_ROOT
  ? path.resolve(operationalEnvironment.APP_ROOT)
  : inferredProjectRoot;

function projectPath(...parts: string[]) {
  return path.join(projectRoot, ...parts);
}

// Code and immutable assets always belong to the installed release. APP_ROOT
// relocates mutable application data only; treating it as a source root makes
// workers lose views, browser fixtures, and public assets when data is mounted
// on a separate volume.
function sourcePath(...parts: string[]) {
  return path.join(inferredProjectRoot, ...parts);
}

export { projectPath, sourcePath };
