import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Api, ApiError } from './api.ts';
import { computeFingerprint, sourceFiles, sourceHash, withEnvFiles } from './fingerprint.ts';
import { syncTree, walkFiles } from './sync.ts';
import { freeDiskGB, tarCreate, tarExtract } from './fsutil.ts';
import { detectToolchain, platformsFor, toolchainFor } from './toolchain.ts';
import { buildEnv, depsHash, installDepsIfChanged, killStale, lockfileRoot, readState, writeState, type Runner } from './runners/common.ts';
import { iosRunner } from './runners/ios.ts';
import { androidRunner } from './runners/android.ts';
import type { JobView, Platform, Toolchain, WorkerCaps } from './types.ts';

export type { Runner } from './runners/common.ts';

const run = promisify(execFile);

export interface WorkerOptions {
  home: string;
  coordinator: string;
  token: string;
  id: string;
  host: string;
  slots: number;
  /** Worker shares a filesystem with the coordinator: publish artifacts by path instead of upload. */
  local: boolean;
  workspaceBudgetGB: number;
  pollWaitMs?: number;
  heartbeatMs?: number;
  toolchain?: () => Promise<Toolchain>;
  fingerprint?: (root: string, platform: Platform, env: Record<string, string>) => Promise<string>;
  runner?: Runner;
  installDeps?: boolean;
  onLog?: (line: string) => void;
  /** Abort a build that runs longer than this (default 90 min). */
  buildTimeoutMs?: number;
}

export interface Worker {
  home: string;
  stop: () => Promise<void>;
  warm: () => string[];
}

export function startWorker(o: WorkerOptions): Worker {
  const api = new Api(o.coordinator, o.token);
  const work = join(o.home, 'work');
  const pollWait = o.pollWaitMs ?? 25_000;
  const heartbeatMs = o.heartbeatMs ?? 15_000;
  const fingerprint = o.fingerprint ?? computeFingerprint;
  const runnerFor = (p: Platform): Runner => o.runner ?? (p === 'ios' ? iosRunner : androidRunner);
  const say = o.onLog ?? ((s: string) => console.log(`[worker ${o.id}] ${s}`));
  const stopper = new AbortController();
  const busy = new Set<string>(); // workspace dirs in use
  const running = new Map<string, AbortController>(); // jobId → abort
  let tc: { value: Toolchain; at: number } | null = null;
  /** Identifies this process: a new session tells the coordinator the old one's jobs are gone. */
  const session = randomUUID();
  const pidDir = join(o.home, 'pids', o.id);
  const ready = killStale(pidDir).then((n) => { if (n) say(`killed ${n} build process group(s) left by a previous worker`); }).catch(() => {});
  let evicting: Promise<void> = Promise.resolve();

  const warm = (): string[] => {
    const out: string[] = [];
    if (!existsSync(work)) return out;
    for (const project of readdirSync(work)) {
      for (const platform of readdirSync(join(work, project))) {
        try {
          if (JSON.parse(readFileSync(join(work, project, platform, 'state.json'), 'utf8')).built) out.push(`${project}/${platform}`);
        } catch {}
      }
    }
    return out.sort();
  };

  const caps = async (): Promise<WorkerCaps> => {
    if (!tc || Date.now() - tc.at > 5 * 60_000) tc = { value: await (o.toolchain ?? detectToolchain)(), at: Date.now() };
    await mkdir(work, { recursive: true });
    return {
      platforms: platformsFor(tc.value), toolchain: tc.value, slots: o.slots, cpus: availableParallelism(),
      freeDiskGB: Math.floor(await freeDiskGB(work)), warm: warm(),
    };
  };

  const heartbeat = setInterval(() => {
    api.json('POST', `/v1/workers/${o.id}/heartbeat`, { host: o.host, session, jobs: [...running.keys()] })
      .then((r: { cancel: string[] }) => {
        for (const id of r.cancel) {
          say(`job ${id} was reassigned or cancelled; stopping it`);
          running.get(id)?.abort();
        }
      })
      .catch(() => {});
  }, heartbeatMs);

  async function handle(job: JobView): Promise<void> {
    const ws = join(work, job.project, job.platform);
    const src = join(ws, 'src');
    const out = join(ws, 'out');
    const abort = new AbortController();
    running.set(job.id, abort);
    const lease = `worker=${o.id}&attempt=${job.attempts}`;
    const timeout = setTimeout(() => { log(`\nexs: build exceeded ${Math.round((o.buildTimeoutMs ?? 90 * 60_000) / 60_000)} min, cancelling\n`); abort.abort(); },
      o.buildTimeoutMs ?? 90 * 60_000);
    const started = Date.now();
    let buf = '';
    const flush = async () => {
      if (!buf) return;
      const chunk = buf; buf = '';
      await api.postText(`/v1/jobs/${job.id}/log`, chunk).catch(() => {});
    };
    const flusher = setInterval(() => void flush(), 1000);
    const log = (s: string) => { buf += s; if (buf.length > 256 * 1024) void flush(); };

    while (busy.has(ws)) await new Promise((r) => setTimeout(r, 250));
    busy.add(ws);
    try {
      // Re-check the toolchain now: an Xcode/JDK switch since we advertised it must not produce a mislabeled binary.
      const nowTc = await (o.toolchain ?? detectToolchain)();
      tc = { value: nowTc, at: Date.now() };
      const have = toolchainFor(job.platform, nowTc);
      if (have !== job.toolchain) throw new Error(`toolchain changed: this worker now has ${have ?? `no ${job.platform} toolchain`}, the job needs ${job.toolchain}`);
      say(`building ${job.projectName} ${job.platform}/${job.variant} (${job.key})`);
      log(`exs: job ${job.id} on ${o.id}, key ${job.key}, workspace ${ws}\n`);
      await mkdir(ws, { recursive: true });
      await rm(out, { recursive: true, force: true });
      await mkdir(out, { recursive: true });

      let files: string[];
      if (job.sourceKind === 'path') {
        if (!job.sourcePath || !existsSync(job.sourcePath)) throw new Error(`source path ${job.sourcePath} not found on ${o.host}`);
        files = withEnvFiles(job.sourcePath, job.appDir ?? '.', await sourceFiles(job.sourcePath));
        const r = await syncTree(job.sourcePath, files, src);
        log(`exs: synced ${r.total} files from ${job.sourcePath} (${r.copied} copied, ${r.deleted} removed)\n`);
      } else {
        const tgz = join(ws, 'source.tgz');
        const staging = join(ws, 'staging');
        await api.download(`/v1/jobs/${job.id}/source?${lease}`, tgz);
        await rm(staging, { recursive: true, force: true });
        await tarExtract(tgz, staging);
        files = await walkFiles(staging);
        const r = await syncTree(staging, files, src);
        await rm(staging, { recursive: true, force: true });
        await rm(tgz, { force: true });
        log(`exs: synced ${r.total} uploaded files (${r.copied} copied, ${r.deleted} removed)\n`);
      }

      const appDir = job.appDir ?? '.';
      const app = appDir === '.' ? src : join(src, appDir);
      if (!existsSync(join(app, 'package.json'))) throw new Error(`app directory ${appDir} has no package.json in the synced source`);
      const env = job.env ?? {};
      const installRoot = lockfileRoot(app, src);
      const deps = await depsHash(src, files);
      if (o.installDeps ?? true) await installDepsIfChanged(installRoot, ws, log, abort.signal, deps, buildEnv(env));
      // @expo/fingerprint asks git whether ios/ and android/ are ignored (CNG) or part of the source (bare). Without a
      // repo it only reads .gitignore files below the app, so a monorepo's root rule is missed and the generated native
      // dirs get hashed. An empty repo makes `git check-ignore` read the synced .gitignore files, the same as the client.
      if (!existsSync(join(src, '.git'))) await run('git', ['init', '-q'], { cwd: src });

      const tFp = Date.now();
      const fp = await fingerprint(app, job.platform, env);
      log(`exs: fingerprint took ${((Date.now() - tFp) / 1000).toFixed(1)}s\n`);
      if (fp !== job.fingerprint) {
        throw new Error(`source changed since it was fingerprinted (client ${job.fingerprint.slice(0, 12)}, worker ${fp.slice(0, 12)}). ` +
          'Make sure node_modules in your worktree matches the lockfile, and that no files changed during the build, then retry.');
      }
      if (job.variant === 'release' && job.sourceHash) {
        const h = await sourceHash(src, files);
        if (h !== job.sourceHash) throw new Error('source changed since it was hashed for this release build; retry');
      }
      log(`exs: fingerprint ${fp.slice(0, 12)} verified\n`);

      const prefix = appDir === '.' ? '' : `${appDir}/`;
      const cng = !files.some((f) => f.startsWith(`${prefix}${job.platform}/`));
      const { artifactPath } = await runnerFor(job.platform)({ job, ws, src, app, out, cng, deps, env: buildEnv(env), log, signal: abort.signal, pidDir });
      const durationMs = Date.now() - started;
      await writeState(ws, { built: true, lastUsed: Date.now() });
      await flush();
      if (o.local) {
        await api.json('POST', `/v1/jobs/${job.id}/artifact-local?${lease}`, { path: artifactPath, durationMs });
      } else {
        const tgz = join(ws, 'artifact.tgz');
        await tarCreate(out, [basename(artifactPath)], tgz);
        await api.upload(`/v1/jobs/${job.id}/artifact?${lease}&file=${encodeURIComponent(basename(artifactPath))}&durationMs=${durationMs}`, tgz);
        await rm(tgz, { force: true });
      }
      say(`built ${job.key} in ${Math.round(durationMs / 1000)}s`);
    } catch (e) {
      const msg = (e as Error).message;
      log(`\nexs: build failed: ${msg}\n`);
      await flush();
      say(`job ${job.id} failed: ${msg.split('\n')[0]}`);
      await api.json('POST', `/v1/jobs/${job.id}/fail?${lease}`, { error: msg }).catch((err) => {
        if (!(err instanceof ApiError && err.status === 409)) say(`could not report failure: ${err.message}`);
      });
    } finally {
      clearInterval(flusher);
      clearTimeout(timeout);
      running.delete(job.id);
      await writeState(ws, { lastUsed: Date.now() }).catch(() => {});
      await rm(out, { recursive: true, force: true }).catch(() => {});
      // One eviction at a time, finished before this slot takes another job.
      evicting = evicting.then(() => evictWorkspaces(ws)).catch((err) => say(`workspace eviction failed: ${err.message}`));
      await evicting;
      busy.delete(ws);
    }
  }

  /** Keep total workspace size under budget by removing least-recently-used workspaces. */
  async function evictWorkspaces(current: string): Promise<void> {
    const entries: { dir: string; lastUsed: number; kb: number }[] = [];
    if (!existsSync(work)) return;
    for (const project of readdirSync(work)) {
      for (const platform of readdirSync(join(work, project))) {
        const dir = join(work, project, platform);
        const { stdout } = await run('du', ['-sk', dir]);
        entries.push({ dir, lastUsed: (await readState(dir)).lastUsed ?? 0, kb: Number(stdout.split('\t')[0]) });
      }
    }
    let total = entries.reduce((s, e) => s + e.kb, 0);
    const budget = o.workspaceBudgetGB * 1024 * 1024;
    for (const e of entries.sort((a, b) => a.lastUsed - b.lastUsed)) {
      if (total <= budget) break;
      if (e.dir === current || busy.has(e.dir)) continue;
      say(`evicting workspace ${e.dir} (${Math.round(e.kb / 1024)} MB) to stay under ${o.workspaceBudgetGB} GB`);
      busy.add(e.dir); // a job for this project waits until the delete finished
      try { await rm(e.dir, { recursive: true, force: true }); } finally { busy.delete(e.dir); }
      total -= e.kb;
    }
  }

  async function loop(slot: number): Promise<void> {
    await ready;
    while (!stopper.signal.aborted) {
      try {
        const r = await api.json<{ job: JobView | null }>('POST', `/v1/workers/${o.id}/next?wait=${pollWait}`,
          { host: o.host, caps: await caps(), slot, session }, stopper.signal);
        if (r.job) await handle(r.job);
      } catch (e) {
        if (stopper.signal.aborted) break;
        say(`coordinator unreachable (${(e as Error).message}); retrying`);
        await new Promise((res) => setTimeout(res, Math.min(5000, pollWait)));
      }
    }
  }

  const loops = Array.from({ length: Math.max(1, o.slots) }, (_, i) => loop(i));

  return {
    home: o.home,
    warm,
    stop: async () => {
      stopper.abort();
      for (const a of running.values()) a.abort();
      clearInterval(heartbeat);
      await Promise.allSettled(loops);
    },
  };
}
