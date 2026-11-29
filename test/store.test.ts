import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Store } from '../src/store.ts';
import type { ArtifactMeta } from '../src/types.ts';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'exs-store-'));
  const db = openDb(join(home, 'exs.db'));
  return { home, db, store: new Store(join(home, 'store'), db) };
}

function meta(key: string, file: string): Omit<ArtifactMeta, 'size' | 'createdAt'> {
  return { key, project: 'p-1', projectName: 'p', platform: 'ios', variant: 'debug', fingerprint: 'f', toolchain: 'xcode-27.1', file, builtBy: 'w', durationMs: 1 };
}

function fakeApp(dir: string, name: string, bytes: number): string {
  const app = join(dir, name);
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'bin'), Buffer.alloc(bytes, 1));
  return app;
}

test('putFromPath moves an .app into store/<key>/ and get returns it', async () => {
  const { home, store } = setup();
  const src = fakeApp(join(home, 'tmp'), 'My.app', 1000);
  const m = await store.putFromPath('k1', src, meta('k1', 'My.app'));
  assert.equal(m.size, 1000);
  assert.equal(existsSync(src), false, 'moved, not copied');
  const got = store.get('k1')!;
  assert.equal(got.path, join(home, 'store', 'k1', 'My.app'));
  assert.equal(readFileSync(join(got.path, 'bin')).length, 1000);
  assert.equal(store.has('k1'), true);
  assert.equal(store.get('nope'), null);
});

test('archive builds a tgz once and extract restores it elsewhere', async () => {
  const { home, store } = setup();
  await store.putFromPath('k1', fakeApp(join(home, 'tmp'), 'A.app', 10), meta('k1', 'A.app'));
  const tgz = await store.archive('k1');
  assert.ok(existsSync(tgz));
  const { home: home2, store: store2 } = setup();
  await store2.putFromArchive('k1', tgz, meta('k1', 'A.app'));
  assert.equal(readFileSync(join(store2.get('k1')!.path, 'bin')).length, 10);
  assert.ok(home2);
});

test('evict removes least-recently-accessed first and respects protect', async () => {
  const { home, store, db } = setup();
  for (const k of ['a', 'b', 'c']) {
    await store.putFromPath(k, fakeApp(join(home, 'tmp', k), 'X.app', 1000), meta(k, 'X.app'));
  }
  db.prepare('UPDATE artifacts SET last_access = ? WHERE key = ?').run(1, 'a');
  db.prepare('UPDATE artifacts SET last_access = ? WHERE key = ?').run(2, 'b');
  db.prepare('UPDATE artifacts SET last_access = ? WHERE key = ?').run(3, 'c');
  const removed = await store.evict(1500, new Set(['a']));
  assert.deepEqual(removed, ['b', 'c'], 'oldest unprotected first, until under budget');
  assert.equal(store.has('a'), true, 'protected survives even though oldest');
  assert.equal(store.totalBytes(), 1000);
});

test('get touches last_access', async () => {
  const { home, store, db } = setup();
  await store.putFromPath('k', fakeApp(join(home, 'tmp'), 'X.app', 1), meta('k', 'X.app'));
  db.prepare('UPDATE artifacts SET last_access = 1 WHERE key = ?').run('k');
  store.get('k');
  const row = db.prepare('SELECT last_access FROM artifacts WHERE key = ?').get('k') as { last_access: number };
  assert.ok(row.last_access > 1);
});
