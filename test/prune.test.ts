import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findPrunable, prune } from '../src/prune.ts';
import { plist } from '../src/launchd.ts';

test('finds build dirs only inside app roots and prune removes exactly those', async () => {
  const root = mkdtempSync(join(tmpdir(), 'exs-prune-'));
  const app = join(root, 'wt', 'venn');
  for (const d of ['ios/build/x', 'ios/Pods/y', 'android/app/build/z', 'src']) mkdirSync(join(app, d), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{}');
  writeFileSync(join(app, 'ios', 'build', 'x', 'big'), Buffer.alloc(4096));
  mkdirSync(join(root, 'notanapp', 'ios', 'build'), { recursive: true }); // no package.json → untouched
  const items = await findPrunable([root]);
  assert.deepEqual(items.map((i) => i.path.slice(app.length + 1)).sort(), ['android/app/build', 'ios/Pods', 'ios/build']);
  await prune(items);
  assert.equal(existsSync(join(app, 'ios', 'build')), false);
  assert.ok(existsSync(join(app, 'src')));
  assert.ok(existsSync(join(root, 'notanapp', 'ios', 'build')));
});

test('LaunchAgent plist runs the daemon with a usable PATH and keeps it alive', () => {
  const p = plist({ node: '/opt/homebrew/bin/node', cli: '/x/src/cli.ts', role: 'daemon', home: '/h/.exs' });
  assert.match(p, /<string>\/x\/src\/cli.ts<\/string>\s*<string>daemon<\/string>/);
  assert.match(p, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:/);
  assert.match(p, /<key>KeepAlive<\/key><true\/>/);
  assert.match(p, /\/h\/.exs\/logs\/daemon.log/);
});

test('I11: prune skips git-tracked build dirs (committed Pods) and symlinked native dirs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'exs-prune2-'));
  const app = join(root, 'app');
  mkdirSync(join(app, 'ios', 'Pods', 'X'), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{}');
  writeFileSync(join(app, 'ios', 'Pods', 'X', 'f.m'), 'tracked');
  execFileSync('git', ['init', '-q'], { cwd: app });
  execFileSync('git', ['add', '-A'], { cwd: app });
  const other = join(root, 'elsewhere');
  mkdirSync(join(other, 'build', 'y'), { recursive: true });
  mkdirSync(join(root, 'app2'));
  writeFileSync(join(root, 'app2', 'package.json'), '{}');
  symlinkSync(other, join(root, 'app2', 'ios'));
  const items = await findPrunable([root]);
  assert.deepEqual(items, []);
});
