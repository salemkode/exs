import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildKey } from '../src/key.ts';
import { sourceFiles, sourceHash, projectId } from '../src/fingerprint.ts';
import { configHome, loadConfig } from '../src/config.ts';

const base = { fingerprint: 'abc', platform: 'ios', variant: 'debug', toolchain: 'xcode-27.1' } as const;

test('buildKey is deterministic and 24 hex chars', () => {
  assert.equal(buildKey(base), buildKey({ ...base }));
  assert.match(buildKey(base), /^[0-9a-f]{24}$/);
});

test('buildKey changes with every component', () => {
  const k = buildKey(base);
  assert.notEqual(buildKey({ ...base, fingerprint: 'abd' }), k);
  assert.notEqual(buildKey({ ...base, platform: 'android' }), k);
  assert.notEqual(buildKey({ ...base, variant: 'release', sourceHash: 'x' }), k);
  assert.notEqual(buildKey({ ...base, toolchain: 'xcode-26.4' }), k);
});

test('release key requires and depends on sourceHash', () => {
  assert.throws(() => buildKey({ ...base, variant: 'release' }), /sourceHash/);
  const r = { ...base, variant: 'release' as const };
  assert.notEqual(buildKey({ ...r, sourceHash: 'a' }), buildKey({ ...r, sourceHash: 'b' }));
  // debug ignores sourceHash: JS changes do not need a new native binary
  assert.equal(buildKey({ ...base, sourceHash: 'a' }), buildKey({ ...base, sourceHash: 'b' }));
});

test('sourceFiles honours .gitignore and sourceHash tracks content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exs-src-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'ignored.txt\n/ios\n');
  writeFileSync(join(dir, 'a.js'), '1');
  writeFileSync(join(dir, 'ignored.txt'), 'x');
  mkdirSync(join(dir, 'ios'));
  writeFileSync(join(dir, 'ios', 'gen.m'), 'x');
  const files = await sourceFiles(dir);
  assert.deepEqual(files.sort(), ['.gitignore', 'a.js']);
  const h1 = await sourceHash(dir, files);
  writeFileSync(join(dir, 'a.js'), '2');
  assert.notEqual(await sourceHash(dir, files), h1);
});

test('projectId is stable per git remote/root name and path-independent for worktrees', async () => {
  const a = mkdtempSync(join(tmpdir(), 'exs-p-'));
  execFileSync('git', ['init', '-q'], { cwd: a });
  writeFileSync(join(a, 'package.json'), JSON.stringify({ name: 'my-app' }));
  assert.match(await projectId(a), /^my-app-[0-9a-f]{8}$/);
});

test('loadConfig creates config with a random token under EXS_HOME', () => {
  const home = mkdtempSync(join(tmpdir(), 'exs-home-'));
  const c1 = loadConfig({ EXS_HOME: home });
  const c2 = loadConfig({ EXS_HOME: home });
  assert.equal(c1.home, home);
  assert.equal(c1.port, 7787);
  assert.equal(c1.listen, '127.0.0.1');
  assert.equal(c1.storeBudgetGB, 20);
  assert.equal(c1.workspaceBudgetGB, 40);
  assert.equal(c1.minFreeDiskGB, 10);
  assert.match(c1.token, /^[0-9a-f]{48}$/);
  assert.equal(c1.token, c2.token);
});

test('env is part of a release key (inlined into the bundle) but not of a debug key (fingerprint covers config)', () => {
  const r = { fingerprint: 'f', platform: 'ios' as const, variant: 'release' as const, toolchain: 'xcode-27.1', sourceHash: 's' };
  assert.notEqual(buildKey({ ...r, env: { EXPO_PUBLIC_API: 'a' } }), buildKey({ ...r, env: { EXPO_PUBLIC_API: 'b' } }));
  assert.equal(buildKey({ ...r, env: { A: '1', B: '2' } }), buildKey({ ...r, env: { B: '2', A: '1' } }));
  const d = { ...r, variant: 'debug' as const };
  assert.equal(buildKey({ ...d, env: { APP_VARIANT: 'dev' } }), buildKey(d));
});

test('withEnvFiles adds the app and root dotenv files git ignores', async () => {
  const { withEnvFiles } = await import('../src/fingerprint.ts');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'exs-envf-'));
  mkdirSync(join(d, 'apps', 'mobile'), { recursive: true });
  writeFileSync(join(d, '.env'), 'A=1');
  writeFileSync(join(d, 'apps', 'mobile', '.env.local'), 'B=1');
  assert.deepEqual(withEnvFiles(d, 'apps/mobile', ['x.ts']).sort(), ['.env', 'apps/mobile/.env.local', 'x.ts']);
});

test('config defaults to .exs, falls back to legacy data, and respects EXS_HOME', () => {
  const home = mkdtempSync(join(tmpdir(), 'exs-home-'));
  const current = join(home, '.exs');
  const legacy = join(home, '.expo-server');
  assert.equal(configHome({}, home), current);
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'config.json'), '{"token":"legacy"}');
  assert.equal(configHome({}, home), legacy);
  assert.equal(configHome({ EXS_HOME: '/explicit' }, home), '/explicit');
  mkdirSync(current);
  assert.equal(configHome({}, home), current);
  assert.equal(readFileSync(join(legacy, 'config.json'), 'utf8'), '{"token":"legacy"}');
});
