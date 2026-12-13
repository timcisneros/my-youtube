import Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sqliteFilePattern = /\.db$/i;
const sqliteCompanionPattern = /\.db-(?:wal|shm|journal)$/i;

// Older data volumes can still contain rolling media from retired publisher
// feeds. Preserve operator metadata and skip the generated media.
function isRetiredPublisherMedia(root: string, candidate: string) {
  return path.dirname(candidate) === path.join(root, 'publisher-live')
    && /^[A-Za-z0-9_-]{11}$/.test(path.basename(candidate));
}

async function findSqliteDatabases(directory: string, root = directory): Promise<string[]> {
  const databases: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (isRetiredPublisherMedia(root, entryPath)) continue;
    if (entry.isDirectory()) {
      databases.push(...await findSqliteDatabases(entryPath, root));
    } else if (entry.isFile() && sqliteFilePattern.test(entry.name)) {
      databases.push(path.relative(root, entryPath));
    }
  }
  return databases;
}

async function createDataBackup(sourceDirectory: string, archivePath: string) {
  const source = path.resolve(sourceDirectory);
  const archive = path.resolve(archivePath);
  if (!archive.endsWith('.tar.gz')) throw new Error('Backup target must end in .tar.gz');
  if (!(await lstat(source)).isDirectory()) throw new Error('Backup source must be a directory');

  await mkdir(path.dirname(archive), { recursive: true });
  const workspace = await mkdtemp(path.join(tmpdir(), 'my-youtube-backup-'));
  const snapshot = path.join(workspace, 'data');
  const partialArchive = `${archive}.partial-${process.pid}`;

  try {
    // Copy ordinary files first, but never copy a live SQLite database or its
    // WAL companions byte-for-byte. Each database is snapshotted below using
    // SQLite's online backup API, which produces one transactionally
    // consistent database while the application remains available.
    await cp(source, snapshot, {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter(candidate) {
        const name = path.basename(candidate);
        return !isRetiredPublisherMedia(source, candidate) && !sqliteFilePattern.test(name) && !sqliteCompanionPattern.test(name);
      },
    });

    for (const relativeDatabasePath of await findSqliteDatabases(source)) {
      const sourceDatabasePath = path.join(source, relativeDatabasePath);
      const snapshotDatabasePath = path.join(snapshot, relativeDatabasePath);
      await mkdir(path.dirname(snapshotDatabasePath), { recursive: true });
      const database = new Database(sourceDatabasePath, { readonly: true, fileMustExist: true });
      try {
        await database.backup(snapshotDatabasePath);
      } finally {
        database.close();
      }
      const snapshotDatabase = new Database(snapshotDatabasePath);
      try {
        snapshotDatabase.pragma('wal_checkpoint(TRUNCATE)');
        snapshotDatabase.pragma('journal_mode = DELETE');
      } finally {
        snapshotDatabase.close();
      }
      await rm(`${snapshotDatabasePath}-wal`, { force: true });
      await rm(`${snapshotDatabasePath}-shm`, { force: true });
      await rm(`${snapshotDatabasePath}-journal`, { force: true });
    }

    await run('tar', ['-czf', partialArchive, '-C', snapshot, '.']);
    await rename(partialArchive, archive);
  } finally {
    await rm(partialArchive, { force: true });
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , sourceDirectory, archivePath] = process.argv;
  if (!sourceDirectory || !archivePath) {
    throw new Error('Usage: backup-data <source-directory> <archive.tar.gz>');
  }
  await createDataBackup(sourceDirectory, archivePath);
}

export { createDataBackup };
