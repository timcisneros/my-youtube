import path from 'node:path';
import { projectPath } from './project-paths.js';

function cookieFilePath() {
  const configured = String(process.env.COOKIES_FILE_PATH || '').trim();
  if (!configured) return projectPath('cookies.txt');
  return path.isAbsolute(configured) ? configured : projectPath(configured);
}

export { cookieFilePath };
