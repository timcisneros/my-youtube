import { readdirSync, readFileSync } from 'node:fs';

export function readWatchPageSource() {
  const modules = readdirSync(new URL('../../player/watch-page/', import.meta.url))
    .filter(file => file.endsWith('.js'))
    .sort();
  return [
    'player-page.js',
    ...modules.map(file => `watch-page/${file}`),
  ].map(file => readFileSync(new URL(`../../player/${file}`, import.meta.url), 'utf8')).join('\n');
}
