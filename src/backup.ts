import { closeSync, openSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';

const userVersion = (db: DatabaseSync) => Number(db.prepare('PRAGMA user_version').get()!.user_version);

/** Copies a live database to a new file and verifies the copy; a failed copy is removed. */
export async function backupDatabase(source: string, target: string): Promise<{ userVersion: number; messages: number }> {
  const input = new DatabaseSync(source, { readOnly: true });
  let created = false;
  const previousMask = process.umask(0o077);
  try {
    const version = userVersion(input);
    // Exclusive create: an existing copy is never overwritten, and only our own file is removed.
    closeSync(openSync(target, 'wx', 0o600));
    created = true;
    // The page-level backup API, not VACUUM INTO: VACUUM may renumber rowids, and messages_fts
    // and message order are joined by rowid. All pages in one step, so writes cannot restart it.
    await backup(input, target, { rate: -1 });
    const copy = new DatabaseSync(target);
    try {
      // One self-contained file, with no -wal or -shm to keep beside it.
      copy.exec('PRAGMA journal_mode=DELETE');
      const check = copy.prepare('PRAGMA integrity_check').all();
      if (check.length !== 1 || check[0]!.integrity_check !== 'ok') throw new Error('the copy failed the integrity check');
      if (userVersion(copy) !== version) throw new Error('the copy has a different user_version');
      return { userVersion: version, messages: Number(copy.prepare('SELECT count(*) n FROM messages').get()!.n) };
    } finally { copy.close(); }
  } catch (error) {
    if (created) for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(target + suffix, { force: true });
    throw error;
  } finally {
    process.umask(previousMask);
    input.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, target, ...rest] = process.argv.slice(2);
  try {
    if (!source || !target || rest.length) throw new Error('usage: node dist/backup.js SOURCE TARGET');
    const result = await backupDatabase(source, target);
    console.log(`Backup verified: user_version ${result.userVersion}, messages ${result.messages}`);
  } catch (error) {
    console.error(`Backup failed: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ')}`);
    process.exitCode = 1;
  }
}
