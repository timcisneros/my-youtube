import { readdirSync, readFileSync } from 'node:fs';

function readPlayerSource(entry, directory) {
  const modules = readdirSync(new URL(`../../player/${directory}/`, import.meta.url))
    .filter(file => file.endsWith('.js'))
    .sort();
  return [
    entry,
    ...modules.map(file => `${directory}/${file}`),
  ].map(file => readFileSync(new URL(`../../player/${file}`, import.meta.url), 'utf8')).join('\n');
}

export function readWatchPageSource() {
  return readPlayerSource('player-page.js', 'watch-page');
}

export function readNativeEngineSource() {
  return readPlayerSource('native-player-engine.js', 'native-engine');
}
