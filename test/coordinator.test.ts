import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api } from '../src/api.ts';
import { tarCreate } from '../src/fsutil.ts';
import { coordinator, caps, req, appTgz, sleep } from './helpers.ts';

async function next(api: Api, id: string, c = caps(), host = 'mac1', wait = 2000) {
  return (await api.json('POST', `/v1/workers/${id}/next?wait=${wait}`, { host, caps: c })).job;
}

test('rejects requests without the token', async (t) => {
  const c = await coordinator(); t.after(c.close);
  await assert.rejects(new Api(c.url, 'wrong').json('GET', '/v1/status'), /token/);
});

test('miss builds once, then the same key is a hit with no new job', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r1 = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/src/app' }));
  assert.equal(r1.status, 'queued');
  assert.equal(r1.needsSource, false);
  const job = await next(c.api, 'w1');
  assert.equal(job.id, r1.jobId);
  assert.equal(job.sourceKind, 'path');
  assert.equal(job.sourcePath, '/src/app');
  await c.api.upload(`/v1/jobs/${job.id}/artifact?worker=w1&file=App.app&durationMs=5`, await appTgz());
  const done = await c.api.json('GET', `/v1/jobs/${job.id}`);
  assert.equal(done.job.state, 'succeeded');
  assert.equal(done.artifact.key, r1.key);
  assert.ok(existsSync(done.artifact.path));

  const r2 = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/other/worktree' }));
  assert.equal(r2.status, 'hit');
  assert.equal(r2.artifact.path, done.artifact.path, 'one copy on disk for both worktrees');
  const st = await c.api.json('GET', '/v1/status');
  assert.equal(st.stats.hits, 1);
  assert.equal(st.stats.misses, 1);
});

test('concurrent identical requests share one job (single-flight)', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const [a, b] = await Promise.all([
    c.api.json('POST', '/v1/builds', req({ sourcePath: '/wt/a' })),
    c.api.json('POST', '/v1/builds', req({ sourcePath: '/wt/b' })),
  ]);
  assert.equal(a.jobId, b.jobId);
  assert.deepEqual([a.status, b.status].sort(), ['joined', 'queued']);
  const n = (c.db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n;
  assert.equal(n, 1);
});

test('a job waits for a toolchain-matching worker', async (t) => {
  const c = await coordinator(); t.after(c.close);
  await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  assert.equal(await next(c.api, 'old', caps({ toolchain: { xcode: '26.4' } }), 'mac1', 300), null);
  assert.ok(await next(c.api, 'new', caps(), 'mac1', 300));
});

test('without a same-host worker the client is asked to upload source; remote worker downloads it', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ clientHost: 'laptop', sourcePath: '/path/to/app' }));
  assert.equal(r.needsSource, true);
  assert.equal(await next(c.api, 'mac2', caps(), 'mac2', 200), null, 'nothing to build before the source arrives');
  const d = mkdtempSync(join(tmpdir(), 'exs-s-'));
  writeFileSync(join(d, 'package.json'), '{}');
  await tarCreate(d, ['package.json'], join(d, 'src.tgz'));
  await c.api.upload(`/v1/jobs/${r.jobId}/source`, join(d, 'src.tgz'));
  const job = await next(c.api, 'mac2', caps(), 'mac2');
  assert.equal(job.sourceKind, 'upload');
  await c.api.download(`/v1/jobs/${job.id}/source?worker=mac2`, join(d, 'got.tgz'));
  assert.ok(existsSync(join(d, 'got.tgz')));
});

test('a dead worker\'s job is re-queued, then failed after 2 attempts', async (t) => {
  const c = await coordinator({ heartbeatTimeoutMs: 150, reapIntervalMs: 50 }); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const j1 = await next(c.api, 'w1');
  assert.equal(j1.attempts, 1);
  await sleep(400);
  const j2 = await next(c.api, 'w2');
  assert.equal(j2.id, r.jobId);
  assert.equal(j2.attempts, 2);
  await sleep(400);
  const final = await c.api.json('GET', `/v1/jobs/${r.jobId}`);
  assert.equal(final.job.state, 'failed');
  assert.match(final.job.error, /worker .* lost/);
});

test('fail marks the job failed and a new request retries with a fresh job', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const j = await next(c.api, 'w1');
  await c.api.json('POST', `/v1/jobs/${j.id}/fail?worker=w1`, { error: 'xcodebuild exit 65' });
  const v = await c.api.json('GET', `/v1/jobs/${r.jobId}`);
  assert.equal(v.job.state, 'failed');
  const r2 = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  assert.notEqual(r2.jobId, r.jobId);
});

test('job wait long-polls until the state changes', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const t0 = Date.now();
  const waiting = c.api.json('GET', `/v1/jobs/${r.jobId}?wait=3000&state=queued`);
  await sleep(100);
  await next(c.api, 'w1');
  const v = await waiting;
  assert.equal(v.job.state, 'running');
  assert.ok(Date.now() - t0 < 2500);
});

test('logs append and read back from an offset', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  await next(c.api, 'w1');
  await c.api.postText(`/v1/jobs/${r.jobId}/log`, 'hello ');
  await c.api.postText(`/v1/jobs/${r.jobId}/log`, 'world\n');
  assert.equal(await c.api.text(`/v1/jobs/${r.jobId}/log`), 'hello world\n');
  assert.equal(await c.api.text(`/v1/jobs/${r.jobId}/log?offset=6`), 'world\n');
});

test('a local client uploads source when the best idle worker is another Mac, uses its path otherwise', async (t) => {
  const c = await coordinator(); t.after(c.close);
  // local worker becomes busy
  await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s', fingerprint: 'busy' }));
  assert.ok(await next(c.api, 'mac1', caps(), 'mac1'));
  // remote worker is idle and polling
  const remote = next(c.api, 'mac2', caps({ cpus: 16 }), 'mac2', 3000);
  await sleep(50);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s', fingerprint: 'offload' }));
  assert.equal(r.needsSource, true, 'local Mac busy, remote idle: offload');
  await c.api.upload(`/v1/jobs/${r.jobId}/source`, await appTgz());
  assert.equal((await remote).id, r.jobId);
  // with nobody idle, a path job waits for the local worker
  const r2 = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s', fingerprint: 'wait-local' }));
  assert.equal(r2.needsSource, false);
});

test('an idle local worker beats a bigger idle remote Mac unless only the remote is warm', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const local = next(c.api, 'mac1', caps({ cpus: 8 }), 'mac1', 3000);
  const remote = next(c.api, 'mac2', caps({ cpus: 24 }), 'mac2', 3000).catch(() => null);
  await sleep(50);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s', fingerprint: 'a' }));
  assert.equal(r.needsSource, false, 'stay local, no upload');
  assert.equal((await local).id, r.jobId);
  await c.api.json('POST', `/v1/jobs/${r.jobId}/fail?worker=mac1`, { error: 'x' });
  const warmRemote = next(c.api, 'mac2', caps({ cpus: 24, warm: ['app-1/ios'] }), 'mac2', 3000).catch(() => null);
  const local2 = next(c.api, 'mac1', caps({ cpus: 8 }), 'mac1', 3000).catch(() => null);
  await sleep(50);
  const r2 = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s', fingerprint: 'b' }));
  assert.equal(r2.needsSource, true, 'remote has the warm workspace');
  void remote; void warmRemote; void local2;
});

// ---- review fixes ----

test('C1: a restarted worker (new session) releases its orphaned job instead of wedging', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const j1 = (await c.api.json('POST', `/v1/workers/mac1/next?wait=2000`, { host: 'mac1', caps: caps(), session: 'A' })).job;
  assert.equal(j1.id, r.jobId);
  const j2 = (await c.api.json('POST', `/v1/workers/mac1/next?wait=2000`, { host: 'mac1', caps: caps(), session: 'B' })).job;
  assert.equal(j2?.id, r.jobId, 'the new process gets the job back');
  assert.equal(j2.attempts, 2);
});

test('C1: running jobs a worker no longer reports are released after the grace period', async (t) => {
  const c = await coordinator({ heartbeatTimeoutMs: 100 }); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  await next(c.api, 'mac1');
  await sleep(150);
  await c.api.json('POST', '/v1/workers/mac1/heartbeat', { host: 'mac1', jobs: [] });
  const v = await c.api.json('GET', `/v1/jobs/${r.jobId}`);
  assert.equal(v.job.state, 'queued');
});

test('I1: a long-poll whose worker went away does not receive a job', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const ac = new AbortController();
  const p = c.api.json('POST', '/v1/workers/ghost/next?wait=5000', { host: 'mac1', caps: caps() }, ac.signal).catch(() => null);
  await sleep(50);
  ac.abort();
  await p;
  await sleep(50);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const v = await c.api.json('GET', `/v1/jobs/${r.jobId}`);
  assert.equal(v.job.state, 'queued', 'not handed to the dead connection');
});

test('I2: joiners are not asked to upload, and racing uploads never delete the source', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const a = await c.api.json('POST', '/v1/builds', req({ clientHost: 'laptop' }));
  const b = await c.api.json('POST', '/v1/builds', req({ clientHost: 'laptop' }));
  assert.equal(a.needsSource, true);
  assert.equal(b.needsSource, false);
  const tgz = await appTgz();
  await Promise.all([c.api.upload(`/v1/jobs/${a.jobId}/source`, tgz), c.api.upload(`/v1/jobs/${a.jobId}/source`, tgz)]);
  const job = await next(c.api, 'mac2', caps(), 'mac2');
  const d = mkdtempSync(join(tmpdir(), 'exs-dl-'));
  await c.api.download(`/v1/jobs/${job.id}/source?worker=mac2`, join(d, 's.tgz'));
  assert.ok(existsSync(join(d, 's.tgz')));
});

test('I3: concurrent downloads of a locally published artifact both succeed', async (t) => {
  const c = await coordinator(); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const j = await next(c.api, 'mac1');
  const out = join(c.home, 'work', 'app-1', 'ios', 'out');
  mkdirSync(join(out, 'App.app'), { recursive: true });
  writeFileSync(join(out, 'App.app', 'bin'), Buffer.alloc(200_000, 7));
  await c.api.json('POST', `/v1/jobs/${j.id}/artifact-local?worker=mac1&attempt=1`, { path: join(out, 'App.app'), durationMs: 1 });
  const d = mkdtempSync(join(tmpdir(), 'exs-dl-'));
  await Promise.all([1, 2, 3].map((i) => c.api.download(`/v1/artifacts/${r.key}/download`, join(d, `${i}.tgz`))));
  const sizes = [1, 2, 3].map((i) => statSync(join(d, `${i}.tgz`)).size);
  assert.ok(sizes.every((s) => s === sizes[0] && s > 0), String(sizes));
});

test('I4: artifact-local only accepts paths inside <home>/work/*/*/out', async (t) => {
  const c = await coordinator(); t.after(c.close);
  await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  const j = await next(c.api, 'mac1');
  const victim = mkdtempSync(join(tmpdir(), 'exs-victim-'));
  await assert.rejects(c.api.json('POST', `/v1/jobs/${j.id}/artifact-local?worker=mac1&attempt=1`, { path: victim }), /workspace/);
  assert.ok(existsSync(victim));
});

test('I8: a path job is only created for a host whose worker can build that platform', async (t) => {
  const c = await coordinator(); t.after(c.close);
  await c.api.json('POST', '/v1/workers/mac1/heartbeat', { host: 'mac1', caps: caps({ platforms: ['ios'], toolchain: { xcode: '27.1' } }) });
  const r = await c.api.json('POST', '/v1/builds', req({ platform: 'android', toolchain: 'java-17', sourcePath: '/s' }));
  assert.equal(r.needsSource, true);
});

test('I10: a stale attempt cannot publish, and an existing artifact is never replaced', async (t) => {
  // Generous timings: attempt 2 must outlive two uploads on a loaded machine.
  const c = await coordinator({ heartbeatTimeoutMs: 1500, reapIntervalMs: 50 }); t.after(c.close);
  const r = await c.api.json('POST', '/v1/builds', req({ sourcePath: '/s' }));
  await next(c.api, 'w1');
  await sleep(1800);
  const j2 = await next(c.api, 'w1');
  assert.equal(j2.attempts, 2);
  await assert.rejects(c.api.upload(`/v1/jobs/${r.jobId}/artifact?worker=w1&attempt=1&file=App.app`, await appTgz()), /not running/);
  await c.api.upload(`/v1/jobs/${r.jobId}/artifact?worker=w1&attempt=2&file=App.app`, await appTgz());
  const first = (await c.api.json('GET', `/v1/artifacts/${r.key}`)).createdAt;
  // a duplicate job for the same key (e.g. raced) publishing again keeps the first copy
  c.db.prepare(`INSERT INTO jobs SELECT 'dup', key, project, project_name, platform, variant, toolchain, fingerprint, source_hash, 'running', 'w1', 1, source_kind, source_path, client_host, NULL, created_at, updated_at, app_dir, env FROM jobs WHERE id = ?`).run(r.jobId);
  await c.api.upload(`/v1/jobs/dup/artifact?worker=w1&attempt=1&file=App.app`, await appTgz('Other.app'));
  const a = await c.api.json('GET', `/v1/artifacts/${r.key}`);
  assert.equal(a.createdAt, first);
  assert.equal(a.file, 'App.app');
});

test('rejects unsafe project ids', async (t) => {
  const c = await coordinator(); t.after(c.close);
  await assert.rejects(c.api.json('POST', '/v1/builds', req({ project: '../../etc' })), /project/);
});
