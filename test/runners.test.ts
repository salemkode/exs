import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { depsHash, installCommand } from '../src/runners/common.ts';

function pkg(dir: string, o: object) { writeFileSync(join(dir, 'package.json'), JSON.stringify(o)); }

test('depsHash ignores package.json scripts (expo prebuild rewrites them) but tracks dependencies and lockfile', async () => {
  const d = mkdtempSync(join(tmpdir(), 'exs-deps-'));
  pkg(d, { dependencies: { expo: '58' }, scripts: { ios: 'expo start --ios' } });
  const h = await depsHash(d);
  pkg(d, { dependencies: { expo: '58' }, scripts: { ios: 'expo run:ios' } });
  assert.equal(await depsHash(d), h);
  pkg(d, { dependencies: { expo: '59' }, scripts: { ios: 'expo run:ios' } });
  assert.notEqual(await depsHash(d), h);
  const h2 = await depsHash(d);
  writeFileSync(join(d, 'package-lock.json'), '{}');
  assert.notEqual(await depsHash(d), h2);
});

test('installCommand follows the lockfile', () => {
  const d = mkdtempSync(join(tmpdir(), 'exs-pm-'));
  assert.deepEqual(installCommand(d)[0], 'npm');
  writeFileSync(join(d, 'package-lock.json'), '{}');
  assert.deepEqual(installCommand(d), ['npm', ['ci', '--no-audit', '--no-fund']]);
  writeFileSync(join(d, 'bun.lock'), '');
  assert.equal(installCommand(d)[0], 'bun');
  writeFileSync(join(d, 'pnpm-lock.yaml'), '');
  assert.equal(installCommand(d)[0], 'pnpm');
});

test('prebuildFlags keeps native dirs: --no-clean on CLIs that clean by default, nothing on older ones', async () => {
  const { prebuildFlags } = await import('../src/runners/common.ts');
  const newHelp = '    --no-clean     Apply changes to the existing native folders instead of recreating them';
  const oldHelp = '    --clean        Delete the native folders and regenerate them before applying changes';
  assert.deepEqual(prebuildFlags(newHelp, false), ['--no-clean']);
  assert.deepEqual(prebuildFlags(newHelp, true), []);
  assert.deepEqual(prebuildFlags(oldHelp, false), []);
  assert.deepEqual(prebuildFlags(oldHelp, true), ['--clean']);
});

test('I6: runCmd records a pidfile while running, and killStale ends leftover process groups', async () => {
  const { runCmd, killStale } = await import('../src/runners/common.ts');
  const { readdirSync, existsSync } = await import('node:fs');
  const pidDir = mkdtempSync(join(tmpdir(), 'exs-pids-'));
  const ac = new AbortController();
  const p = runCmd('sleep', ['30'], { cwd: tmpdir(), log: () => {}, signal: ac.signal, pidDir });
  await new Promise((r) => setTimeout(r, 100));
  const files = readdirSync(pidDir);
  assert.equal(files.length, 1);
  const pid = Number(files[0]);
  const killed = await killStale(pidDir);
  assert.equal(killed, 1);
  await assert.rejects(p);
  assert.equal(existsSync(join(pidDir, files[0])), false);
  assert.throws(() => process.kill(pid, 0));
});

test('I6: cancel escalates to SIGKILL for commands that ignore SIGTERM', async () => {
  const { runCmd } = await import('../src/runners/common.ts');
  const ac = new AbortController();
  const t0 = Date.now();
  const p = runCmd('sh', ['-c', 'trap "" TERM; sleep 30'], { cwd: tmpdir(), log: () => {}, signal: ac.signal, killGraceMs: 300 });
  await new Promise((r) => setTimeout(r, 150));
  ac.abort();
  await assert.rejects(p, /cancelled/);
  assert.ok(Date.now() - t0 < 3000);
});

test('I9: preserveDuring keeps Pods across a clean prebuild that deletes ios/', async () => {
  const { preserveDuring } = await import('../src/runners/common.ts');
  const { mkdirSync, rmSync, existsSync, readFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'exs-keep-'));
  mkdirSync(join(root, 'ios', 'Pods'), { recursive: true });
  writeFileSync(join(root, 'ios', 'Pods', 'Manifest.lock'), 'm');
  writeFileSync(join(root, 'ios', 'Podfile.lock'), 'l');
  writeFileSync(join(root, 'ios', 'Stale.plist'), 'old plugin output');
  await preserveDuring(root, ['ios/Pods', 'ios/Podfile.lock'], async () => {
    rmSync(join(root, 'ios'), { recursive: true });
    mkdirSync(join(root, 'ios'));
    writeFileSync(join(root, 'ios', 'Podfile'), 'new');
  });
  assert.equal(readFileSync(join(root, 'ios', 'Pods', 'Manifest.lock'), 'utf8'), 'm');
  assert.equal(readFileSync(join(root, 'ios', 'Podfile.lock'), 'utf8'), 'l');
  assert.equal(existsSync(join(root, 'ios', 'Stale.plist')), false, 'stale native output is gone');
});

test('monorepo depsHash: workspace package.json and nested lockfiles count, other files do not', async () => {
  const { depsHash, lockfileRoot } = await import('../src/runners/common.ts');
  const d = mkdtempSync(join(tmpdir(), 'exs-deps-mono-'));
  mkdirSync(join(d, 'apps', 'mobile'), { recursive: true });
  mkdirSync(join(d, 'packages', 'ui'), { recursive: true });
  writeFileSync(join(d, 'bun.lock'), 'lock');
  writeFileSync(join(d, 'package.json'), '{"workspaces":["apps/*"]}');
  writeFileSync(join(d, 'apps', 'mobile', 'package.json'), '{"dependencies":{"a":"1"},"scripts":{"x":"y"}}');
  writeFileSync(join(d, 'packages', 'ui', 'package.json'), '{"dependencies":{"b":"1"}}');
  writeFileSync(join(d, 'apps', 'mobile', 'App.tsx'), '1');
  const files = ['bun.lock', 'package.json', 'apps/mobile/package.json', 'packages/ui/package.json', 'apps/mobile/App.tsx'];
  const h = await depsHash(d, files);
  writeFileSync(join(d, 'apps', 'mobile', 'App.tsx'), '2');
  writeFileSync(join(d, 'apps', 'mobile', 'package.json'), '{"dependencies":{"a":"1"},"scripts":{"x":"z"}}');
  assert.equal(await depsHash(d, files), h, 'source and scripts changes do not reinstall');
  writeFileSync(join(d, 'packages', 'ui', 'package.json'), '{"dependencies":{"b":"2"}}');
  assert.notEqual(await depsHash(d, files), h);
  assert.equal(lockfileRoot(join(d, 'apps', 'mobile'), d), d);
});
