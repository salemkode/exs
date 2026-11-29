import { createReadStream, existsSync, lstatSync, realpathSync } from 'node:fs';
import { stat, rm, mkdir, appendFile, open, rename } from 'node:fs/promises';
import { join, basename, relative, sep } from 'node:path';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Server } from 'node:http';
import { openDb, bump, stats, type Db } from './db.ts';
import { Store } from './store.ts';
import { Router, HttpError, readJson, readText, readToFile, type Ctx } from './http.ts';
import { buildKey } from './key.ts';
import { pickWorker, eligible, score, type SchedWorker } from './scheduler.ts';
import type { BuildRequest, JobState, JobView, WorkerCaps } from './types.ts';

export const VERSION = '0.1.0';

export interface CoordinatorOptions {
  home: string;
  port: number;
  listen: string;
  token: string;
  minFreeDiskGB: number;
  storeBudgetGB: number;
  /** Host name of this machine; path-sourced jobs from it can run on its local worker. */
  hostName?: string;
  heartbeatTimeoutMs?: number;
  reapIntervalMs?: number;
  sourceTimeoutMs?: number;
  maxAttempts?: number;
}

export interface Coordinator {
  url: string;
  db: Db;
  store: Store;
  close: () => Promise<void>;
}

interface KnownWorker { id: string; host: string; caps: WorkerCaps; lastSeen: number; session?: string }
interface Waiter { workerId: string; alive: () => boolean; resolve: (job: JobView | null) => void }

const ACTIVE: JobState[] = ['awaiting_source', 'queued', 'running'];
const TERMINAL: JobState[] = ['succeeded', 'failed'];

type JobRow = {
  id: string; key: string; project: string; project_name: string; platform: string; variant: string;
  toolchain: string; fingerprint: string; source_hash: string | null; state: string; worker_id: string | null;
  attempts: number; source_kind: string | null; source_path: string | null; client_host: string;
  error: string | null; created_at: number; updated_at: number; app_dir: string | null; env: string | null;
};

function view(r: JobRow): JobView {
  return {
    id: r.id, key: r.key, project: r.project, projectName: r.project_name, platform: r.platform as JobView['platform'],
    variant: r.variant as JobView['variant'], toolchain: r.toolchain, fingerprint: r.fingerprint,
    state: r.state as JobState, workerId: r.worker_id, attempts: r.attempts, error: r.error,
    createdAt: r.created_at, updatedAt: r.updated_at, sourceKind: r.source_kind as JobView['sourceKind'],
    sourcePath: r.source_path, clientHost: r.client_host, sourceHash: r.source_hash,
    appDir: r.app_dir ?? '.', env: r.env ? JSON.parse(r.env) : {},
  };
}

function safeName(f: string | null): string {
  if (!f || f !== basename(f) || f.startsWith('.')) throw new HttpError(400, 'bad artifact file name');
  return f;
}

export async function startCoordinator(o: CoordinatorOptions): Promise<Coordinator> {
  const hb = o.heartbeatTimeoutMs ?? 60_000;
  const maxAttempts = o.maxAttempts ?? 2;
  const sourceTimeout = o.sourceTimeoutMs ?? 10 * 60_000;
  const host = o.hostName ?? hostname().replace(/\.local$/, '');
  const db = openDb(join(o.home, 'exs.db'));
  const store = new Store(join(o.home, 'store'), db);
  const logs = join(o.home, 'logs');
  const uploads = join(o.home, 'uploads');
  await mkdir(logs, { recursive: true });

  const workers = new Map<string, KnownWorker>();
  const waiters: Waiter[] = [];
  const jobWaiters = new Map<string, Set<() => void>>();

  // Jobs left running by a previous coordinator: give their workers one heartbeat window to come back.
  for (const r of db.prepare(`SELECT DISTINCT worker_id FROM jobs WHERE state = 'running' AND worker_id IS NOT NULL`).all() as { worker_id: string }[]) {
    const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(r.worker_id) as { id: string; host: string; caps: string } | undefined;
    if (w) workers.set(w.id, { id: w.id, host: w.host, caps: JSON.parse(w.caps), lastSeen: Date.now() });
  }

  const getJob = (id: string): JobRow => {
    const r = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    if (!r) throw new HttpError(404, `no job ${id}`);
    return r;
  };

  const setJob = (id: string, patch: Partial<Pick<JobRow, 'state' | 'worker_id' | 'attempts' | 'error' | 'source_kind' | 'source_path'>>) => {
    const cols = Object.keys(patch);
    db.prepare(`UPDATE jobs SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...cols.map((c) => (patch as Record<string, string | number | null>)[c]), Date.now(), id);
    const set = jobWaiters.get(id);
    if (set) for (const fn of [...set]) fn();
  };

  const runningOn = (workerId: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'running' AND worker_id = ?`).get(workerId) as { n: number }).n;

  /** Give a worker's running jobs back to the queue (or fail them at max attempts). */
  const release = (j: JobRow, why: string) => {
    const msg = `${why} (attempt ${j.attempts}/${maxAttempts})`;
    if (j.attempts >= maxAttempts) setJob(j.id, { state: 'failed', error: msg });
    else setJob(j.id, { state: 'queued', worker_id: null, error: msg });
  };
  const runningJobs = (workerId: string) =>
    db.prepare(`SELECT * FROM jobs WHERE state = 'running' AND worker_id = ?`).all(workerId) as JobRow[];

  const seen = (id: string, workerHost: string, caps?: WorkerCaps, session?: string) => {
    const prev = workers.get(id);
    if (session && prev?.session && prev.session !== session) {
      // The worker process restarted: whatever its old process was building is gone.
      for (const j of runningJobs(id)) release(j, `worker ${id} restarted`);
    }
    const w: KnownWorker = { id, host: workerHost, caps: caps ?? prev?.caps ?? { platforms: [], toolchain: {}, slots: 1, cpus: 1, freeDiskGB: 0, warm: [] }, lastSeen: Date.now(), session: session ?? prev?.session };
    workers.set(id, w);
    db.prepare(`INSERT INTO workers(id, host, caps, last_seen, online) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(id) DO UPDATE SET host = excluded.host, caps = excluded.caps, last_seen = excluded.last_seen, online = 1`)
      .run(id, w.host, JSON.stringify(w.caps), w.lastSeen);
  };

  const dispatch = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (!waiters[i].alive()) waiters.splice(i, 1)[0].resolve(null);
    }
    const queued = db.prepare(`SELECT * FROM jobs WHERE state = 'queued' ORDER BY created_at`).all() as JobRow[];
    for (const job of queued) {
      const ids = [...new Set(waiters.map((x) => x.workerId))];
      if (ids.length === 0) return;
      const candidates: SchedWorker[] = ids.map((id) => {
        const w = workers.get(id)!;
        return { id, host: w.host, caps: w.caps, running: runningOn(id) };
      });
      const wid = pickWorker(
        { project: job.project, platform: job.platform as JobView['platform'], toolchain: job.toolchain, sourceKind: job.source_kind as JobView['sourceKind'], clientHost: job.client_host },
        candidates, o.minFreeDiskGB);
      if (!wid) continue;
      const i = waiters.findIndex((x) => x.workerId === wid);
      const [waiter] = waiters.splice(i, 1);
      setJob(job.id, { state: 'running', worker_id: wid, attempts: job.attempts + 1, error: null });
      waiter.resolve(view(getJob(job.id)));
    }
  };

  const reap = () => {
    const now = Date.now();
    for (const w of workers.values()) {
      if (waiters.some((x) => x.workerId === w.id)) { w.lastSeen = now; continue; }
      if (now - w.lastSeen <= hb) continue;
      workers.delete(w.id);
      db.prepare('UPDATE workers SET online = 0 WHERE id = ?').run(w.id);
      for (const j of runningJobs(w.id)) release(j, `worker ${w.id} lost`);
    }
    const stale = db.prepare(`SELECT id FROM jobs WHERE state = 'awaiting_source' AND created_at < ?`).all(now - sourceTimeout) as { id: string }[];
    for (const s of stale) setJob(s.id, { state: 'failed', error: 'source was never uploaded' });
    dispatch();
  };
  const reaper = setInterval(reap, o.reapIntervalMs ?? 5000);

  const assigned = (c: Ctx): JobRow => {
    const j = getJob(c.params.id);
    const wid = c.query.get('worker') ?? '';
    const attempt = c.query.get('attempt');
    if (j.state !== 'running' || j.worker_id !== wid || (attempt !== null && Number(attempt) !== j.attempts)) {
      throw new HttpError(409, `job ${j.id} is not running on ${wid || '?'} (attempt ${attempt ?? '?'})`);
    }
    const w = workers.get(wid);
    if (w) seen(wid, w.host);
    return j;
  };

  const publish = async (j: JobRow, store_: () => Promise<unknown>, discard: () => Promise<void>) => {
    // One copy per key: if another job already published this key, keep that one.
    if (store.has(j.key)) await discard();
    else await store_();
    setJob(j.id, { state: 'succeeded', error: null });
    if (j.source_kind === 'upload' && j.source_path) await rm(j.source_path, { force: true });
    await store.evict(o.storeBudgetGB * 1024 ** 3, new Set([j.key]));
  };

  const result = (j: JobRow) => ({ job: view(j), artifact: j.state === 'succeeded' ? store.get(j.key, false) : null });

  const meta = (j: JobRow, file: string, workerId: string, durationMs: number) => ({
    key: j.key, project: j.project, projectName: j.project_name, platform: j.platform as JobView['platform'],
    variant: j.variant as JobView['variant'], fingerprint: j.fingerprint, toolchain: j.toolchain, file, builtBy: workerId, durationMs,
  });

  const sendFile = async (c: Ctx, file: string) => {
    const { size } = await stat(file);
    c.res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': size });
    await pipeline(createReadStream(file), c.res);
  };

  const workRoot = join(o.home, 'work');
  /** artifact-local moves a directory into the store: allow only loopback callers and <home>/work/<p>/<platform>/out/<artifact>. */
  const localArtifactPath = (c: Ctx, p: string | undefined): string => {
    const addr = c.req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) throw new HttpError(403, 'artifact-local is only allowed from this Mac');
    if (!p || !existsSync(p) || lstatSync(p).isSymbolicLink()) throw new HttpError(400, 'artifact path not found in a worker workspace');
    const rel = relative(existsSync(workRoot) ? realpathSync(workRoot) : workRoot, realpathSync(p));
    const parts = rel.split(sep);
    if (rel.startsWith('..') || parts.length !== 4 || parts[2] !== 'out') throw new HttpError(400, 'artifact path not found in a worker workspace');
    return realpathSync(p);
  };

  const r = new Router()
    .on('GET', '/v1/health', () => ({ ok: true, version: VERSION, host }))
    .on('POST', '/v1/builds', async (c) => {
      const b = await readJson<BuildRequest>(c.req);
      if (!['ios', 'android'].includes(b.platform)) throw new HttpError(400, 'platform must be ios or android');
      if (!['debug', 'release'].includes(b.variant)) throw new HttpError(400, 'variant must be debug or release');
      if (!b.fingerprint || !b.toolchain || !b.project || !b.clientHost) throw new HttpError(400, 'missing fingerprint, toolchain, project or clientHost');
      // project becomes a workspace directory name on workers
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(b.project)) throw new HttpError(400, 'bad project id');
      const appDir = b.appDir ?? '.';
      if (appDir.startsWith('/') || appDir.split('/').some((p) => p === '..' || p === '')) throw new HttpError(400, 'appDir must be a relative path inside the source');
      const env = b.env ?? {};
      for (const [k, v] of Object.entries(env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || typeof v !== 'string' || v.length > 4096) throw new HttpError(400, `bad env entry ${k}`);
      }
      let key: string;
      try { key = buildKey(b); } catch (e) { throw new HttpError(400, (e as Error).message); }
      const hit = store.get(key);
      if (hit) { bump(db, 'hits'); return { status: 'hit', key, artifact: hit }; }
      const active = db.prepare(`SELECT * FROM jobs WHERE key = ? AND state IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY created_at LIMIT 1`)
        .get(key, ...ACTIVE) as JobRow | undefined;
      if (active) {
        bump(db, 'joins');
        // Only the client that created the job uploads; a second upload would race the first.
        return { status: 'joined', key, jobId: active.id, needsSource: false };
      }
      bump(db, 'misses');
      // Path sources avoid copying the tree, but pin the job to the client's Mac. Upload instead when the
      // best idle worker right now is another Mac (e.g. this one is busy and a second Mac is free).
      const idleIds = [...new Set(waiters.map((x) => x.workerId))];
      const bestIdle = pickWorker(
        { project: b.project, platform: b.platform, toolchain: b.toolchain, sourceKind: 'upload', clientHost: b.clientHost },
        idleIds.map((id) => ({ id, host: workers.get(id)!.host, caps: workers.get(id)!.caps, running: runningOn(id) })), o.minFreeDiskGB);
      const sjob = { project: b.project, platform: b.platform, toolchain: b.toolchain, sourceKind: 'upload' as const, clientHost: b.clientHost };
      const asSched = (id: string) => ({ id, host: workers.get(id)!.host, caps: workers.get(id)!.caps, running: runningOn(id) });
      const bestLocal = pickWorker(sjob, idleIds.filter((id) => workers.get(id)!.host === b.clientHost).map(asSched), o.minFreeDiskGB);
      // Uploading costs time, so an idle local worker wins unless the remote one has the warm workspace.
      const offload = bestIdle !== null && workers.get(bestIdle)!.host !== b.clientHost &&
        (bestLocal === null || score(sjob, asSched(bestIdle)) - score(sjob, asSched(bestLocal)) >= 100);
      // A path job is pinned to the client's Mac, so that Mac needs a worker that can build it.
      const sameHost = !!b.sourcePath && !offload && (
        [...workers.values()].some((w) => w.host === b.clientHost && eligible(
          { project: b.project, platform: b.platform, toolchain: b.toolchain, sourceKind: 'path', clientHost: b.clientHost },
          { id: w.id, host: w.host, caps: w.caps, running: 0 }, o.minFreeDiskGB)));
      const id = randomUUID().slice(0, 13);
      const now = Date.now();
      db.prepare(`INSERT INTO jobs (id, key, project, project_name, platform, variant, toolchain, fingerprint, source_hash, state,
        worker_id, attempts, source_kind, source_path, client_host, error, created_at, updated_at, app_dir, env)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(
        id, key, b.project, b.projectName ?? b.project, b.platform, b.variant, b.toolchain, b.fingerprint, b.sourceHash ?? null,
        sameHost ? 'queued' : 'awaiting_source', sameHost ? 'path' : null, sameHost ? b.sourcePath! : null, b.clientHost, now, now,
        appDir, JSON.stringify(env));
      dispatch();
      return { status: sameHost ? 'queued' : 'awaiting_source', key, jobId: id, needsSource: !sameHost };
    })
    .on('GET', '/v1/jobs', (c) => {
      const limit = Math.min(200, Number(c.query.get('limit') ?? 20));
      return { jobs: (db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit) as JobRow[]).map(view) };
    })
    .on('GET', '/v1/jobs/:id', async (c) => {
      let j = getJob(c.params.id);
      const wait = Math.min(60_000, Number(c.query.get('wait') ?? 0));
      const state = c.query.get('state');
      const unchanged = () => !TERMINAL.includes(j.state as JobState) && (state ? j.state === state : true);
      if (wait > 0 && unchanged()) {
        await new Promise<void>((resolve) => {
          const set = jobWaiters.get(j.id) ?? new Set();
          jobWaiters.set(j.id, set);
          const done = () => { clearTimeout(t); set.delete(done); resolve(); };
          const t = setTimeout(done, wait);
          set.add(done);
          c.res.once('close', done);
        });
        j = getJob(c.params.id);
      }
      return result(j);
    })
    .on('PUT', '/v1/jobs/:id/source', async (c) => {
      const j = getJob(c.params.id);
      if (j.state !== 'awaiting_source') { c.req.resume(); return { ok: true, ignored: true }; }
      const file = join(uploads, `${j.id}.tgz`);
      const tmp = join(uploads, `.${j.id}.${randomUUID()}.part`);
      await readToFile(c.req, tmp);
      if (getJob(j.id).state !== 'awaiting_source') { await rm(tmp, { force: true }); return { ok: true, ignored: true }; }
      await rename(tmp, file);
      setJob(j.id, { state: 'queued', source_kind: 'upload', source_path: file });
      dispatch();
      return { ok: true };
    })
    .on('GET', '/v1/jobs/:id/source', async (c) => {
      const j = assigned(c);
      if (j.source_kind !== 'upload' || !j.source_path || !existsSync(j.source_path)) throw new HttpError(404, 'no uploaded source');
      await sendFile(c, j.source_path);
    })
    .on('POST', '/v1/jobs/:id/log', async (c) => {
      const j = getJob(c.params.id);
      await appendFile(join(logs, `${j.id}.log`), await readText(c.req, 8 << 20));
      return { ok: true };
    })
    .on('GET', '/v1/jobs/:id/log', async (c) => {
      const j = getJob(c.params.id);
      const file = join(logs, `${j.id}.log`);
      const offset = Number(c.query.get('offset') ?? 0);
      let text = '';
      if (existsSync(file)) {
        const fh = await open(file, 'r');
        try {
          const { size } = await fh.stat();
          const len = Math.max(0, size - offset);
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, offset);
          text = buf.toString('utf8');
        } finally { await fh.close(); }
      }
      c.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      c.res.end(text);
    })
    .on('PUT', '/v1/jobs/:id/artifact', async (c) => {
      const j = assigned(c);
      const file = safeName(c.query.get('file'));
      const tgz = join(o.home, 'incoming', `${j.id}.${randomUUID()}.tgz`);
      try {
        await readToFile(c.req, tgz);
        assigned(c); // the upload can outlive the lease: check again before publishing
        await publish(j, () => store.putFromArchive(j.key, tgz, meta(j, file, j.worker_id!, Number(c.query.get('durationMs') ?? 0))), async () => {});
      } finally { await rm(tgz, { force: true }); }
      return result(getJob(j.id));
    })
    .on('POST', '/v1/jobs/:id/artifact-local', async (c) => {
      const j = assigned(c);
      const b = await readJson<{ path: string; durationMs: number }>(c.req);
      const path = localArtifactPath(c, b.path);
      await publish(j, () => store.putFromPath(j.key, path, meta(j, safeName(basename(path)), j.worker_id!, b.durationMs ?? 0)),
        () => rm(path, { recursive: true, force: true }));
      return result(getJob(j.id));
    })
    .on('POST', '/v1/jobs/:id/fail', async (c) => {
      const j = assigned(c);
      const b = await readJson<{ error?: string }>(c.req);
      setJob(j.id, { state: 'failed', error: (b.error ?? 'build failed').slice(0, 4000) });
      if (j.source_kind === 'upload' && j.source_path) await rm(j.source_path, { force: true });
      return { ok: true };
    })
    .on('POST', '/v1/workers/:id/next', async (c) => {
      const b = await readJson<{ host: string; caps: WorkerCaps; session?: string }>(c.req);
      const id = c.params.id;
      seen(id, b.host, b.caps, b.session);
      const wait = Math.min(60_000, Number(c.query.get('wait') ?? 25_000));
      const alive = () => !c.res.destroyed && !c.res.writableEnded && !c.req.socket.destroyed;
      const job = await new Promise<JobView | null>((resolve) => {
        const waiter: Waiter = { workerId: id, alive, resolve: (jv) => { clearTimeout(t); resolve(jv); } };
        const drop = () => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) { waiters.splice(i, 1); resolve(null); }
        };
        const t = setTimeout(drop, wait);
        c.res.once('close', () => { clearTimeout(t); drop(); });
        waiters.push(waiter);
        dispatch();
      });
      if (job && !alive()) {
        // Handed out just as the connection died: put it back without spending an attempt.
        db.prepare(`UPDATE jobs SET state = 'queued', worker_id = NULL, attempts = attempts - 1, updated_at = ? WHERE id = ? AND state = 'running'`).run(Date.now(), job.id);
        dispatch();
        return { job: null };
      }
      seen(id, b.host);
      return { job };
    })
    .on('POST', '/v1/workers/:id/heartbeat', async (c) => {
      const b = await readJson<{ host: string; caps?: WorkerCaps; jobs?: string[]; session?: string }>(c.req);
      seen(c.params.id, b.host, b.caps, b.session);
      if (b.jobs) {
        // Running jobs the worker no longer reports (crashed mid-build, lost response) go back to the queue
        // once they are older than the heartbeat window, so a just-dispatched job is not released by mistake.
        const listed = new Set(b.jobs);
        for (const j of runningJobs(c.params.id)) {
          if (!listed.has(j.id) && Date.now() - j.updated_at > hb) release(j, `worker ${c.params.id} no longer runs it`);
        }
        dispatch();
      }
      const cancel = (b.jobs ?? []).filter((jid) => {
        const j = db.prepare('SELECT state, worker_id FROM jobs WHERE id = ?').get(jid) as { state: string; worker_id: string } | undefined;
        return !j || j.state !== 'running' || j.worker_id !== c.params.id;
      });
      return { cancel };
    })
    .on('GET', '/v1/artifacts', () => ({ artifacts: store.list() }))
    .on('GET', '/v1/artifacts/:key', (c) => {
      const a = store.get(c.params.key);
      if (!a) throw new HttpError(404, `no artifact ${c.params.key}`);
      return a;
    })
    .on('GET', '/v1/artifacts/:key/download', async (c) => {
      if (!store.has(c.params.key)) throw new HttpError(404, `no artifact ${c.params.key}`);
      await sendFile(c, await store.archive(c.params.key));
    })
    .on('GET', '/v1/status', () => {
      const counts = db.prepare(`SELECT state, COUNT(*) AS n FROM jobs GROUP BY state`).all() as { state: string; n: number }[];
      const known = db.prepare('SELECT * FROM workers ORDER BY id').all() as { id: string; host: string; caps: string; last_seen: number; online: number }[];
      return {
        version: VERSION,
        host,
        workers: known.map((w) => ({
          id: w.id, host: w.host, caps: JSON.parse(w.caps), lastSeen: w.last_seen,
          online: workers.has(w.id), running: runningOn(w.id), idle: waiters.some((x) => x.workerId === w.id),
        })),
        jobs: Object.fromEntries(counts.map((x) => [x.state, x.n])),
        active: (db.prepare(`SELECT * FROM jobs WHERE state IN ('awaiting_source','queued','running') ORDER BY created_at`).all() as JobRow[]).map(view),
        stats: { hits: 0, misses: 0, joins: 0, ...stats(db) },
        store: { artifacts: store.list().length, bytes: store.totalBytes(), budgetBytes: o.storeBudgetGB * 1024 ** 3 },
      };
    });

  const server: Server = await r.listen(o.port, o.listen, o.token);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : o.port;
  const shownHost = o.listen === '0.0.0.0' || o.listen === '::' ? '127.0.0.1' : o.listen;
  return {
    url: `http://${shownHost}:${port}`,
    db,
    store,
    close: async () => {
      clearInterval(reaper);
      for (const w of waiters.splice(0)) w.resolve(null);
      for (const set of jobWaiters.values()) for (const fn of [...set]) fn();
      await new Promise((res) => setImmediate(res));
      server.closeAllConnections();
      await new Promise<void>((res) => server.close(() => res()));
      db.close();
    },
  };
}
