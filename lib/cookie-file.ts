import { operationalEnvironment } from './runtime-config.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { projectPath } from './project-paths.js';

function cookieFilePath() {
  const configured = String(operationalEnvironment.COOKIES_FILE_PATH || '').trim();
  if (!configured) return projectPath('cookies.txt');
  return path.isAbsolute(configured) ? configured : projectPath(configured);
}

async function saveCookieFile(text: string) {
  const destination = cookieFilePath();
  const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, text, { mode: 0o600 });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export { cookieFilePath, saveCookieFile };
