import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, statSync, utimesSync, symlinkSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncTree, walkFiles } from '../src/sync.ts';

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'exs-sync-'));
  const src = join(root, 'src'), dest = join(root, 'dest');
  mkdirSync(join(src, 'lib'), { recursive: true });
  writeFileSync(join(src, 'a.js'), 'a');
  writeFileSync(join(src, 'lib', 'b.js'), 'b');
  symlinkSync('a.js', join(src, 'link.js'));
  return { root, src, dest };
}

test('copies listed files, preserving mtime and symlinks', async () => {
  const { src, dest } = tree();
  utimesSync(join(src, 'a.js'), 1_000_000, 1_000_000);
  const r = await syncTree(src, ['a.js', 'lib/b.js', 'link.js'], dest);
  assert.equal(r.copied, 3);
  assert.equal(readFileSync(join(dest, 'lib', 'b.js'), 'utf8'), 'b');
  assert.equal(statSync(join(dest, 'a.js')).mtimeMs, 1_000_000_000);
  assert.equal(readlinkSync(join(dest, 'link.js')), 'a.js');
});

test('second sync copies nothing when unchanged and only changed files after an edit', async () => {
  const { src, dest } = tree();
  const files = ['a.js', 'lib/b.js'];
  await syncTree(src, files, dest);
  assert.equal((await syncTree(src, files, dest)).copied, 0);
  writeFileSync(join(src, 'a.js'), 'changed');
  const r = await syncTree(src, files, dest);
  assert.equal(r.copied, 1);
  assert.equal(readFileSync(join(dest, 'a.js'), 'utf8'), 'changed');
});

test('deletes files it synced before that left the list, never generated files', async () => {
  const { src, dest } = tree();
  await syncTree(src, ['a.js', 'lib/b.js'], dest);
  mkdirSync(join(dest, 'ios'), { recursive: true });
  writeFileSync(join(dest, 'ios', 'Generated.m'), 'gen');
  mkdirSync(join(dest, 'node_modules'));
  rmSync(join(src, 'lib', 'b.js'));
  const r = await syncTree(src, ['a.js'], dest);
  assert.equal(r.deleted, 1);
  assert.equal(existsSync(join(dest, 'lib', 'b.js')), false);
  assert.equal(existsSync(join(dest, 'lib')), false, 'empty dirs pruned');
  assert.ok(existsSync(join(dest, 'ios', 'Generated.m')));
  assert.ok(existsSync(join(dest, 'node_modules')));
});

test('a file replacing a directory (and vice versa) syncs', async () => {
  const { src, dest } = tree();
  await syncTree(src, ['a.js', 'lib/b.js'], dest);
  rmSync(join(src, 'lib'), { recursive: true });
  writeFileSync(join(src, 'lib'), 'now a file');
  await syncTree(src, ['a.js', 'lib'], dest);
  assert.equal(readFileSync(join(dest, 'lib'), 'utf8'), 'now a file');
});

test('walkFiles lists files and symlinks relative to root', async () => {
  const { src } = tree();
  assert.deepEqual((await walkFiles(src)).sort(), ['a.js', 'lib/b.js', 'link.js']);
});

test('rejects paths escaping the root', async () => {
  const { src, dest } = tree();
  await assert.rejects(syncTree(src, ['../evil'], dest), /outside/);
});

test('sub-millisecond source mtimes do not cause recopies', async () => {
  const { src, dest } = tree();
  utimesSync(join(src, 'a.js'), 1_795_922_966.5207559, 1_795_922_966.5207559);
  await syncTree(src, ['a.js'], dest);
  assert.equal((await syncTree(src, ['a.js'], dest)).copied, 0);
});

test('identical content from another worktree keeps the workspace mtime (no native recompiles on worktree switch)', async () => {
  const { syncTree } = await import('../src/sync.ts');
  const { mkdtempSync, writeFileSync, statSync, utimesSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const a = mkdtempSync(join(tmpdir(), 'exs-wa-'));
  const b = mkdtempSync(join(tmpdir(), 'exs-wb-'));
  const dest = mkdtempSync(join(tmpdir(), 'exs-wd-'));
  writeFileSync(join(a, 'm.swift'), 'same'); utimesSync(join(a, 'm.swift'), 1000, 1000);
  writeFileSync(join(b, 'm.swift'), 'same'); utimesSync(join(b, 'm.swift'), 2000, 2000);
  await syncTree(a, ['m.swift'], dest);
  const r = await syncTree(b, ['m.swift'], dest);
  assert.equal(r.copied, 0);
  assert.equal(Math.round(statSync(join(dest, 'm.swift')).mtimeMs / 1000), 1000);
  writeFileSync(join(b, 'm.swift'), 'diff');
  assert.equal((await syncTree(b, ['m.swift'], dest)).copied, 1);
});
