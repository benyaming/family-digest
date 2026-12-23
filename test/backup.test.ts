import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase } from '../src/backup.js';
import { Store } from '../src/db.js';
import { fixture } from './helpers.js';

function scratch(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'family-backup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const rows = (db: DatabaseSync) => db.prepare('SELECT rowid, external_id FROM messages ORDER BY rowid').all();

test('backup: a live WAL database is copied with its uncheckpointed rows and rowids', async t => {
  const directory = scratch(t), source = join(directory, 'family.sqlite'), target = join(directory, 'copy.sqlite');
  const store = new Store(source);
  t.after(() => store.close());
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  for (const id of ['first', 'second', 'third']) store.insert(fixture(id));
  store.db.exec("DELETE FROM messages WHERE external_id='first'");
  assert.ok(statSync(`${source}-wal`).size > 0);

  const result = await backupDatabase(source, target);

  const version = Number(store.db.prepare('PRAGMA user_version').get()!.user_version);
  assert.deepEqual(result, { userVersion: version, messages: 2 });
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('copy.')), ['copy.sqlite']);
  const copy = new DatabaseSync(target, { readOnly: true });
  t.after(() => copy.close());
  assert.equal(Number(copy.prepare('PRAGMA user_version').get()!.user_version), version);
  assert.deepEqual(rows(copy), rows(store.db));
  assert.deepEqual(rows(copy).map(row => row.rowid), [2, 3]);
});

test('backup: an existing target is refused and left untouched', async t => {
  const directory = scratch(t), source = join(directory, 'family.sqlite'), target = join(directory, 'copy.sqlite');
  new Store(source).close();
  writeFileSync(target, 'earlier copy');
  await assert.rejects(backupDatabase(source, target), /EEXIST/);
  assert.equal(readFileSync(target, 'utf8'), 'earlier copy');
});

test('backup: a missing or invalid source leaves no target', async t => {
  const directory = scratch(t), target = join(directory, 'copy.sqlite');
  await assert.rejects(backupDatabase(join(directory, 'missing.sqlite'), target));
  assert.equal(existsSync(target), false);
  const garbage = join(directory, 'garbage.sqlite');
  writeFileSync(garbage, 'not a database '.repeat(500));
  await assert.rejects(backupDatabase(garbage, target), /not a database/);
  assert.equal(existsSync(target), false);
  // Fails only once the copy has been made.
  const other = join(directory, 'other.sqlite');
  new DatabaseSync(other).close();
  await assert.rejects(backupDatabase(other, target), /no such table/);
  assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('copy.')), []);
});
