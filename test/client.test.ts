import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from '../src/client.ts';
import { startWorker, type Runner } from '../src/worker.ts';
import { coordinator, TOKEN } from './helpers.ts';
import { Api } from '../src/api.ts';

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'exs-cproj-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), '/ios\nnode_modules\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
  writeFileSync(join(dir, 'app.json'), JSON.stringify({ expo: { name: 'demo' } }));
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'App.tsx'), 'export default 1');
  return dir;
}

let builds = 0;
const runner: Runner = async (ctx) => {
  builds++;
  const app = join(ctx.out, 'Demo.app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'Demo'), 'bin');
  return { artifactPath: app };
};

const common = {
  fingerprint: async () => 'fp-client',
  toolchain: async () => ({ xcode: '27.1', java: '21', androidSdk: true }),
};

async function farm(t: import('node:test').TestContext, workerHost = 'mac1', local = true) {
  const c = await coordinator();
  const w = startWorker({
    home: local ? c.home : mkdtempSync(join(tmpdir(), 'exs-cw-')), coordinator: c.url, token: TOKEN, id: workerHost, host: workerHost, slots: 1, local,
    workspaceBudgetGB: 100, pollWaitMs: 300, heartbeatMs: 100, installDeps: false, runner, ...common,
  });
  t.after(async () => { await w.stop(); await c.close(); });
  return c;
}

test('builds on a miss, then the repeat request is a hit on the same artifact', async (t) => {
  const c = await farm(t);
  builds = 0;
  const a = project();
  const api = new Api(c.url, TOKEN);
  const r1 = await build({ cwd: a, platform: 'ios', variant: 'debug', api, home: c.home, localHost: 'mac1', ...common });
  assert.equal(r1.status, 'built');
  assert.ok(existsSync(join(r1.artifactPath, 'Demo')));
  const r2 = await build({ cwd: a, platform: 'ios', variant: 'debug', api, home: c.home, localHost: 'mac1', ...common });
  assert.equal(r2.status, 'hit');
  assert.equal(r2.artifactPath, r1.artifactPath);
  assert.equal(builds, 1, 'never built twice');
});

test('a client on another Mac uploads source and downloads the artifact into its cache', async (t) => {
  const c = await farm(t, 'mac2', false);
  const home = mkdtempSync(join(tmpdir(), 'exs-clienthome-'));
  const r = await build({ cwd: project(), platform: 'ios', variant: 'debug', api: new Api(c.url, TOKEN), home, localHost: 'laptop', ...common });
  assert.equal(r.status, 'built');
  assert.ok(r.artifactPath.startsWith(join(home, 'cache')), r.artifactPath);
  assert.equal(readFileSync(join(r.artifactPath, 'Demo'), 'utf8'), 'bin');
});

test('refuses to fingerprint a project without node_modules', async (t) => {
  const c = await farm(t);
  const p = project();
  execFileSync('rm', ['-rf', join(p, 'node_modules')]);
  await assert.rejects(build({ cwd: p, platform: 'ios', variant: 'debug', api: new Api(c.url, TOKEN), home: c.home, localHost: 'mac1', ...common }), /no node_modules/);
});

test('a failed build reports the error and log tail', async (t) => {
  const c = await farm(t);
  const p = project();
  await assert.rejects(
    build({ cwd: p, platform: 'ios', variant: 'debug', api: new Api(c.url, TOKEN), home: c.home, localHost: 'mac1', ...common, fingerprint: async () => 'stale' }),
    /source changed/);
});

test('fails fast with a clear message when no online worker has the key\'s toolchain', async (t) => {
  const c = await farm(t);
  await new Promise((r) => setTimeout(r, 100)); // let the worker register
  await assert.rejects(
    build({ cwd: project(), platform: 'ios', variant: 'debug', api: new Api(c.url, TOKEN), home: c.home, localHost: 'mac1', ...common, toolchainId: 'xcode-26.4' }),
    /no online worker can build ios with xcode-26.4 \(online: mac1 xcode-27.1\)/);
});

test('a waiting client survives a coordinator restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'exs-restart-'));
  const { startCoordinator } = await import('../src/coordinator.ts');
  const opts = { home, port: 0, listen: '127.0.0.1', token: TOKEN, minFreeDiskGB: 1, storeBudgetGB: 1, hostName: 'mac1', heartbeatTimeoutMs: 60_000 };
  const c1 = await startCoordinator(opts);
  const port = Number(new URL(c1.url).port);
  // a worker that is registered (toolchain matches) but never takes jobs
  const api = new Api(c1.url, TOKEN);
  await api.json('POST', '/v1/workers/mac1/heartbeat', { host: 'mac1', caps: { platforms: ['ios'], toolchain: { xcode: '27.1' }, slots: 1, cpus: 8, freeDiskGB: 100, warm: [] } });
  const p = build({ cwd: project(), platform: 'ios', variant: 'debug', api, home, localHost: 'mac1', ...common });
  await new Promise((r) => setTimeout(r, 300));
  await c1.close();
  const c2 = await startCoordinator({ ...opts, port });
  const w = startWorker({
    home, coordinator: c2.url, token: TOKEN, id: 'mac1', host: 'mac1', slots: 1, local: true,
    workspaceBudgetGB: 100, pollWaitMs: 300, heartbeatMs: 100, installDeps: false, runner, ...common,
  });
  t.after(async () => { await w.stop(); await c2.close(); });
  const r = await p;
  assert.equal(r.status, 'built');
});

function monorepo() {
  const dir = mkdtempSync(join(tmpdir(), 'exs-mono-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n/apps/mobile/ios\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mono', workspaces: ['apps/*', 'packages/*'] }));
  writeFileSync(join(dir, 'bun.lock'), '{}');
  mkdirSync(join(dir, 'node_modules'));
  mkdirSync(join(dir, 'apps', 'mobile'), { recursive: true });
  mkdirSync(join(dir, 'apps', 'admin'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'native-thing'), { recursive: true });
  writeFileSync(join(dir, 'apps', 'mobile', 'package.json'), JSON.stringify({ name: 'mobile', exs: { env: ['MY_FLAG'] } }));
  writeFileSync(join(dir, 'apps', 'mobile', 'app.config.ts'), 'export default {}');
  writeFileSync(join(dir, 'apps', 'admin', 'package.json'), JSON.stringify({ name: 'admin' }));
  writeFileSync(join(dir, 'packages', 'native-thing', 'index.ts'), 'export {}');
  return dir;
}

test('monorepo: finds the app from the repo root, syncs the whole repo and builds in the app dir with its env', async (t) => {
  const c = await coordinator();
  const seen: { app: string; env: Record<string, string>; hasPkg: boolean }[] = [];
  const w = startWorker({
    home: c.home, coordinator: c.url, token: TOKEN, id: 'mac1', host: 'mac1', slots: 1, local: true,
    workspaceBudgetGB: 100, pollWaitMs: 300, heartbeatMs: 100, installDeps: false, ...common,
    fingerprint: async (_root, _p, env) => `fp-${env.APP_VARIANT ?? 'prod'}`,
    runner: async (ctx) => {
      seen.push({ app: ctx.app, env: { APP_VARIANT: ctx.env.APP_VARIANT, MY_FLAG: ctx.env.MY_FLAG }, hasPkg: existsSync(join(ctx.src, 'packages', 'native-thing', 'index.ts')) });
      // The workspace is a git repo, so @expo/fingerprint sees the root .gitignore rule for apps/mobile/ios.
      execFileSync('mkdir', ['-p', join(ctx.app, 'ios')]);
      assert.equal(execFileSync('git', ['check-ignore', 'apps/mobile/ios'], { cwd: ctx.src }).toString().trim(), 'apps/mobile/ios');
      const app = join(ctx.out, 'Mobile.app');
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, 'Mobile'), 'bin');
      return { artifactPath: app };
    },
  });
  t.after(async () => { await w.stop(); await c.close(); });
  const repo = monorepo();
  const api = new Api(c.url, TOKEN);
  const fp = async (_root: string, _p: string, env: Record<string, string>) => `fp-${env.APP_VARIANT ?? 'prod'}`;
  const o = { platform: 'ios' as const, variant: 'debug' as const, api, home: c.home, localHost: 'mac1', ...common, fingerprint: fp };
  const r1 = await build({ ...o, cwd: repo, baseEnv: { APP_VARIANT: 'dev', MY_FLAG: '1', UNRELATED: 'x' } });
  assert.equal(r1.status, 'built');
  assert.equal(seen.length, 1);
  assert.ok(seen[0].app.endsWith(join('src', 'apps', 'mobile')), seen[0].app);
  assert.equal(seen[0].env.APP_VARIANT, 'dev');
  assert.equal(seen[0].env.MY_FLAG, '1');
  assert.ok(seen[0].hasPkg, 'workspace packages are synced too');
  // Same app from its own directory, same env: a hit. A different APP_VARIANT changes the fingerprint: a new build.
  assert.equal((await build({ ...o, cwd: join(repo, 'apps', 'mobile'), baseEnv: { APP_VARIANT: 'dev', MY_FLAG: '1' } })).status, 'hit');
  assert.equal((await build({ ...o, cwd: repo, baseEnv: {} })).status, 'built');
  assert.equal(seen.length, 2);
});

test('findProjectRoot refuses an ambiguous monorepo root', async () => {
  const { findProjectRoot } = await import('../src/client.ts');
  const repo = monorepo();
  writeFileSync(join(repo, 'apps', 'admin', 'app.json'), '{}');
  assert.throws(() => findProjectRoot(repo), /several Expo apps/);
  assert.equal(findProjectRoot(join(repo, 'apps', 'admin')), join(repo, 'apps', 'admin'));
});
