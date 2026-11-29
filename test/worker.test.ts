import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { startWorker, type Runner } from '../src/worker.ts';
import { tarFiles } from '../src/fsutil.ts';
import { coordinator, req, TOKEN, sleep } from './helpers.ts';
import type { Api } from '../src/api.ts';

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'exs-proj-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), '/ios\nnode_modules\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
  writeFileSync(join(dir, 'app.json'), '{}');
  writeFileSync(join(dir, 'App.tsx'), 'export default 1');
  return dir;
}

const fakeRunner = (calls: string[] = []): Runner => async (ctx) => {
  calls.push(ctx.job.id);
  ctx.log(`building ${ctx.job.platform} cng=${ctx.cng}\n`);
  mkdirSync(join(ctx.src, 'ios'), { recursive: true });
  writeFileSync(join(ctx.src, 'ios', 'Generated.m'), 'gen');
  const app = join(ctx.out, 'Demo.app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'Demo'), 'bin');
  return { artifactPath: app };
};

async function waitJob(api: Api, id: string) {
  for (let i = 0; i < 100; i++) {
    const v = await api.json('GET', `/v1/jobs/${id}?wait=1000&state=running`);
    if (v.job.state === 'succeeded' || v.job.state === 'failed') return v;
    await sleep(20);
  }
  throw new Error('job did not finish');
}

function worker(c: { url: string; home: string }, over: Partial<Parameters<typeof startWorker>[0]> = {}) {
  // a local worker shares the coordinator's home (artifact-local only accepts <home>/work/... paths)
  const home = over.local === false ? mkdtempSync(join(tmpdir(), 'exs-wk-')) : c.home;
  return startWorker({
    home, coordinator: c.url, token: TOKEN, id: 'w1', host: 'mac1', slots: 1, local: true,
    workspaceBudgetGB: 100, pollWaitMs: 300, heartbeatMs: 100,
    toolchain: async () => ({ xcode: '27.1', java: '21', androidSdk: true }),
    fingerprint: async () => 'fp1', runner: fakeRunner(), installDeps: false, ...over,
  });
}

test('path job: syncs into the shared workspace, builds, publishes the artifact locally', async (t) => {
  const c = await coordinator();
  const src = project();
  const calls: string[] = [];
  const w = worker(c, { runner: fakeRunner(calls) }); t.after(async () => { await w.stop(); await c.close(); });
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: src }));
  const v = await waitJob(c.api, r.jobId);
  assert.equal(v.job.state, 'succeeded', v.job.error);
  assert.equal(readFileSync(join(v.artifact.path, 'Demo'), 'utf8'), 'bin');
  assert.equal(calls.length, 1);
  const ws = join(w.home, 'work', 'app-1', 'ios', 'src');
  assert.ok(existsSync(join(ws, 'App.tsx')));
  // exs makes an empty repo there (for @expo/fingerprint's ignore checks); the client's .git is never copied.
  assert.throws(() => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, stdio: 'pipe' }));
  const log = await c.api.text(`/v1/jobs/${r.jobId}/log`);
  assert.match(log, /building ios cng=true/);
  assert.deepEqual(w.warm(), ['app-1/ios']);
});

test('fingerprint mismatch fails the job and never runs the build', async (t) => {
  const c = await coordinator();
  const calls: string[] = [];
  const w = worker(c, { fingerprint: async () => 'different', runner: fakeRunner(calls) }); t.after(async () => { await w.stop(); await c.close(); });
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: project() }));
  const v = await waitJob(c.api, r.jobId);
  assert.equal(v.job.state, 'failed');
  assert.match(v.job.error, /source changed/);
  assert.equal(calls.length, 0);
  assert.equal(v.artifact, null);
});

test('runner failure is reported with its message', async (t) => {
  const c = await coordinator();
  const w = worker(c, { runner: async () => { throw new Error('xcodebuild exited 65'); } }); t.after(async () => { await w.stop(); await c.close(); });
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: project() }));
  const v = await waitJob(c.api, r.jobId);
  assert.equal(v.job.state, 'failed');
  assert.match(v.job.error, /xcodebuild exited 65/);
});

test('remote worker: downloads uploaded source and uploads the artifact', async (t) => {
  const c = await coordinator();
  const w = worker(c, { id: 'mac2', host: 'mac2', local: false }); t.after(async () => { await w.stop(); await c.close(); });
  const src = project();
  const r = await c.api.json('POST', '/v1/builds', req({ clientHost: 'laptop', sourcePath: src }));
  assert.equal(r.needsSource, true);
  const tgz = join(mkdtempSync(join(tmpdir(), 'exs-up-')), 'src.tgz');
  await tarFiles(src, ['.gitignore', 'package.json', 'App.tsx'], tgz);
  await c.api.upload(`/v1/jobs/${r.jobId}/source`, tgz);
  const v = await waitJob(c.api, r.jobId);
  assert.equal(v.job.state, 'succeeded', v.job.error);
  assert.equal(v.artifact.builtBy, 'mac2');
  assert.ok(existsSync(join(v.artifact.path, 'Demo')));
  assert.ok(existsSync(join(w.home, 'work', 'app-1', 'ios', 'src', 'App.tsx')));
});

test('second build of a changed project reuses the workspace and keeps generated files', async (t) => {
  const c = await coordinator();
  const w = worker(c); t.after(async () => { await w.stop(); await c.close(); });
  const src = project();
  await waitJob(c.api, (await c.api.json('POST', '/v1/builds', req({ sourcePath: src }))).jobId);
  writeFileSync(join(src, 'New.tsx'), 'x');
  const v = await waitJob(c.api, (await c.api.json('POST', '/v1/builds', req({ sourcePath: src, fingerprint: 'fp2' }))).jobId);
  // fake fingerprint still says fp1 → must refuse: proves we verify per job
  assert.equal(v.job.state, 'failed');
  const ws = join(w.home, 'work', 'app-1', 'ios', 'src');
  assert.ok(existsSync(join(ws, 'ios', 'Generated.m')), 'generated native dir survives re-sync');
  assert.ok(existsSync(join(ws, 'New.tsx')));
});

test('I7: a toolchain that changed since the worker advertised it fails the job instead of mislabeling it', async (t) => {
  const c = await coordinator();
  let calls = 0;
  const w = worker(c, { toolchain: async () => ({ xcode: calls++ === 0 ? '27.1' : '27.2' }) });
  t.after(async () => { await w.stop(); await c.close(); });
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: project() }));
  const v = await waitJob(c.api, r.jobId);
  assert.equal(v.job.state, 'failed');
  assert.match(v.job.error, /toolchain changed/);
});

test('I5: workspace eviction never races the next build of the evicted project', async (t) => {
  const c = await coordinator();
  const w = worker(c, { workspaceBudgetGB: 0 });
  t.after(async () => { await w.stop(); await c.close(); });
  const a = project(), b = project();
  for (const [src, project, fp] of [[a, 'a-1', 'fp1'], [b, 'b-1', 'fp1'], [a, 'a-1', 'fp1']] as const) {
    const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: src, project, fingerprint: fp, variant: 'debug', toolchain: 'xcode-27.1', projectName: project }));
    if (r.status === 'hit') continue;
    const v = await waitJob(c.api, r.jobId);
    assert.equal(v.job.state, 'succeeded', v.job.error);
  }
});
