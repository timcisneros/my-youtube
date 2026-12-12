import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createDataBackup } from '../scripts/backup-data.ts';

test('online data backup snapshots SQLite separately from ordinary files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'my-youtube-backup-test-'));
  const source = path.join(root, 'source');
  const restored = path.join(root, 'restored');
  const archive = path.join(root, 'backup.tar.gz');
  mkdirSync(source);
  mkdirSync(restored);
  writeFileSync(path.join(source, 'cookies.txt'), 'ordinary-data');

  const feed = path.join('publisher-live', 'LocalLive01');
  mkdirSync(path.join(source, feed), { recursive: true });
  writeFileSync(path.join(source, 'publisher-live', 'feeds.json'), '{}');
  writeFileSync(path.join(source, feed, 'index.m3u8'), '#EXTM3U');
  writeFileSync(path.join(source, feed, 'segment.ts'), 'ephemeral media');

  const database = new Database(path.join(source, 'tags.db'));
  try {
    database.pragma('journal_mode = WAL');
    database.exec('CREATE TABLE videos (id TEXT PRIMARY KEY, title TEXT NOT NULL)');
    database.prepare('INSERT INTO videos VALUES (?, ?)').run('PLAYERTEST1', 'Snapshot title');
    await createDataBackup(source, archive);
  } finally {
    database.close();
  }

  try {
    execFileSync('tar', ['-xzf', archive, '-C', restored]);
    assert.equal(readFileSync(path.join(restored, 'cookies.txt'), 'utf8'), 'ordinary-data');
    assert.equal(readFileSync(path.join(restored, 'publisher-live', 'feeds.json'), 'utf8'), '{}');
    assert.equal(existsSync(path.join(restored, feed)), false);
    const snapshot = new Database(path.join(restored, 'tags.db'), { readonly: true });
    try {
      assert.deepEqual(
        snapshot.prepare('SELECT * FROM videos').get(),
        { id: 'PLAYERTEST1', title: 'Snapshot title' },
      );
    } finally {
      snapshot.close();
    }
    assert.throws(() => readFileSync(path.join(restored, 'tags.db-wal')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
