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

function youtubeCookieFile(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const entries = text.split(/\r?\n/).filter(line => {
    const fields = line.split('\t');
    const domain = fields[0].replace(/^#HttpOnly_/, '');
    return fields.length === 7 && /^\.?(?:[a-z0-9-]+\.)*youtube\.com$/i.test(domain);
  });
  return entries.length > 0 ? '# Netscape HTTP Cookie File\n' + entries.join('\n') + '\n' : null;
}

async function saveCookieFile(text: string) {
  const cookies = youtubeCookieFile(text);
  if (!cookies) throw new Error('Invalid cookies.txt file. YouTube cookies are required.');

  const destination = cookieFilePath();
  const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, cookies, { mode: 0o600 });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export { cookieFilePath, saveCookieFile, youtubeCookieFile };
