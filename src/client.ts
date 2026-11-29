import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Api } from './api.ts';
import { collectEnv, computeFingerprint, withEnvFiles, findAppRoot, projectId, projectName, sourceFiles, sourceHash, sourceRootOf } from './fingerprint.ts';
import { buildKey } from './key.ts';
import { detectToolchain, toolchainFor } from './toolchain.ts';
import { tarExtract, tarFiles } from './fsutil.ts';
import type { ArtifactMeta, JobView, Platform, Toolchain, Variant } from './types.ts';

export interface BuildOptions {
  cwd: string;
  platform: Platform;
  variant: Variant;
  api: Api;
  /** exs home on this machine (for the download cache). */
  home: string;
  localHost: string;
  /** Override the toolchain part of the key, e.g. "xcode-27.1". */
  toolchainId?: string;
  /** Env for the app config on top of what is picked up from process.env (APP_VARIANT, EXPO_PUBLIC_*). */
  env?: Record<string, string>;
  /** Environment to pick env from (default process.env). */
  baseEnv?: Record<string, string | undefined>;
  fingerprint?: (root: string, p: Platform, env: Record<string, string>) => Promise<string>;
  toolchain?: () => Promise<Toolchain>;
  onStatus?: (s: string) => void;
  onLog?: (s: string) => void;
}

export interface BuildResult {
  status: 'hit' | 'built' | 'joined';
  key: string;
  artifactPath: string;
  artifact: ArtifactMeta;
  jobId?: string;
  ms: number;
}

/** A submitted build: either already done (hit) or a job to wait for. */
export interface Submitted {
  status: 'hit' | 'queued' | 'joined';
  key: string;
  jobId?: string;
  coordHost: string;
  /** Set when status is hit. */
  result?: BuildResult;
  t0: number;
}

export { findAppRoot as findProjectRoot } from './fingerprint.ts';

/** Pick the toolchain id: this Mac's if it can build the platform, otherwise what the online workers have. */
async function resolveToolchain(o: BuildOptions): Promise<string> {
  if (o.toolchainId) return o.toolchainId;
  const local = toolchainFor(o.platform, await (o.toolchain ?? detectToolchain)());
  if (local) return local;
  const st = await o.api.json('GET', '/v1/status');
  const ids = (st.workers as { online: boolean; caps: { toolchain: Toolchain } }[])
    .filter((w) => w.online).map((w) => toolchainFor(o.platform, w.caps.toolchain)).filter(Boolean) as string[];
  if (!ids.length) throw new Error(`no ${o.platform} toolchain on this Mac and no online worker can build ${o.platform}`);
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

async function localPath(o: Pick<BuildOptions, 'home' | 'localHost' | 'api' | 'onStatus'>, coordHost: string, a: ArtifactMeta & { path: string }): Promise<string> {
  if (coordHost === o.localHost && existsSync(a.path)) return a.path;
  const dir = join(o.home, 'cache', a.key);
  const dest = join(dir, a.file);
  if (existsSync(dest)) return dest;
  // Unique temp names + extract-then-rename: concurrent or interrupted downloads never leave a half .app at dest.
  const tag = `${process.pid}-${randomUUID()}`;
  const tgz = join(o.home, 'cache', `.${a.key}.${tag}.tgz`);
  const staging = join(o.home, 'cache', `.${a.key}.${tag}`);
  o.onStatus?.(`downloading ${a.file} (${Math.round(a.size / 1e6)} MB)`);
  try {
    await o.api.download(`/v1/artifacts/${a.key}/download`, tgz);
    await tarExtract(tgz, staging);
    await mkdir(dir, { recursive: true });
    await rename(join(staging, a.file), dest).catch((e) => { if (!existsSync(dest)) throw e; });
  } finally {
    await rm(tgz, { force: true });
    await rm(staging, { recursive: true, force: true });
  }
  return dest;
}

/** Retry through coordinator restarts (connection refused/reset) for up to 2 minutes; other errors pass through. */
async function retrying<T>(say: (s: string) => void, fn: () => Promise<T>): Promise<T> {
  const until = Date.now() + 120_000;
  let warned = false;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const network = e instanceof TypeError && /fetch failed/.test(e.message);
      if (!network || Date.now() > until) throw e;
      if (!warned) { say('lost the build server, reconnecting…'); warned = true; }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function hasNodeModules(appRoot: string, sourceRoot: string): boolean {
  for (let d = appRoot; ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules'))) return true;
    if (d === sourceRoot || dirname(d) === d) return false;
  }
}

/** Fingerprint the app, ask the coordinator for its key, and upload source when a remote worker needs it. */
export async function submit(o: BuildOptions): Promise<Submitted> {
  const t0 = Date.now();
  const say = o.onStatus ?? (() => {});
  const app = realpathSync(findAppRoot(o.cwd));
  const root = await sourceRootOf(app);
  const appDir = relative(root, app) || '.';
  if (!hasNodeModules(app, root)) {
    throw new Error(`${app} has no node_modules. Run your package manager's install first: the fingerprint needs installed native modules.`);
  }
  const env = collectEnv(app, o.baseEnv ?? process.env, o.env);
  const [toolchain, health] = await Promise.all([resolveToolchain(o), o.api.json('GET', '/v1/health')]);
  say(`fingerprinting ${appDir === '.' ? app : `${appDir} in ${root}`}${Object.keys(env).length ? ` with ${Object.keys(env).join(', ')}` : ''}`);
  const fingerprint = await (o.fingerprint ?? computeFingerprint)(app, o.platform, env);
  const files = withEnvFiles(root, appDir, await sourceFiles(root));
  const sh = o.variant === 'release' ? await sourceHash(root, files) : undefined;
  const pid = await projectId(app);
  const key = buildKey({ fingerprint, platform: o.platform, variant: o.variant, toolchain, sourceHash: sh, env });
  say(`key ${key} (fingerprint ${fingerprint.slice(0, 12)}, ${toolchain})`);

  const r = await o.api.json('POST', '/v1/builds', {
    project: pid, projectName: projectName(app), platform: o.platform, variant: o.variant, fingerprint, toolchain,
    sourceHash: sh, sourcePath: root, appDir, env, clientHost: o.localHost,
  });
  if (r.key !== key) throw new Error(`coordinator computed key ${r.key}, client ${key}: version mismatch between exs installs`);
  if (r.status === 'hit') {
    say('cache hit, nothing to build');
    const result: BuildResult = { status: 'hit', key, artifact: r.artifact, artifactPath: await localPath(o, health.host, r.artifact), ms: Date.now() - t0 };
    return { status: 'hit', key, coordHost: health.host, result, t0 };
  }
  const jobId: string = r.jobId;
  const st = await o.api.json('GET', '/v1/status');
  const online = (st.workers as { id: string; online: boolean; caps: { toolchain: Toolchain } }[]).filter((w) => w.online);
  if (!online.some((w) => toolchainFor(o.platform, w.caps.toolchain) === toolchain)) {
    const have = online.map((w) => `${w.id} ${toolchainFor(o.platform, w.caps.toolchain) ?? `no ${o.platform}`}`).join(', ') || 'none';
    throw new Error(`no online worker can build ${o.platform} with ${toolchain} (online: ${have}). ` +
      `Job ${jobId} stays queued and will build when a matching worker connects.` +
      (o.platform === 'android' ? ' If this Mac pins a JDK via JAVA_HOME, re-run `exs install-agent` from that shell.' : ''));
  }
  if (r.needsSource) {
    say(`uploading ${files.length} source files`);
    const tmp = await mkdtemp(join(tmpdir(), 'exs-up-'));
    try {
      await tarFiles(root, files, join(tmp, 'src.tgz'));
      await o.api.upload(`/v1/jobs/${jobId}/source`, join(tmp, 'src.tgz'));
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }
  say(r.status === 'joined' ? `same build already in progress (job ${jobId}), waiting for it` : `queued job ${jobId}`);
  return { status: r.status === 'joined' ? 'joined' : 'queued', key, jobId, coordHost: health.host, t0 };
}

export interface WaitOptions extends Pick<BuildOptions, 'api' | 'home' | 'localHost' | 'onStatus' | 'onLog'> {
  /** Give up waiting (the build keeps going) after this many ms; returns null. */
  timeoutMs?: number;
}

/** Wait for a submitted job. Returns null if timeoutMs passes first; throws if the build failed. */
export async function waitFor(s: Submitted, o: WaitOptions): Promise<BuildResult | null> {
  if (s.result) return s.result;
  const say = o.onStatus ?? (() => {});
  const jobId = s.jobId!;
  const until = o.timeoutMs === undefined ? Infinity : Date.now() + o.timeoutMs;
  let state = '';
  let offset = 0;
  let job: JobView;
  let artifact: (ArtifactMeta & { path: string }) | null = null;
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) return null;
    const wait = Math.max(100, Math.min(o.onLog ? 2000 : 20000, left));
    const v = await retrying(say, () => o.api.json('GET', `/v1/jobs/${jobId}?wait=${wait}${state ? `&state=${state}` : ''}`));
    job = v.job;
    artifact = v.artifact;
    if (o.onLog) {
      const chunk = await retrying(say, () => o.api.text(`/v1/jobs/${jobId}/log?offset=${offset}`));
      offset += Buffer.byteLength(chunk);
      if (chunk) o.onLog(chunk);
    }
    if (job.state !== state) {
      state = job.state;
      if (state === 'running') say(`building on ${job.workerId} (attempt ${job.attempts})`);
      if (state === 'queued' && job.error) say(`re-queued: ${job.error}`);
    }
    if (state === 'succeeded' || state === 'failed') break;
  }
  if (state === 'failed' || !artifact) {
    const log = await o.api.text(`/v1/jobs/${jobId}/log`).catch(() => '');
    const tail = log.trim().split('\n').slice(-30).join('\n');
    throw new Error(`build failed: ${job.error ?? 'unknown error'}${tail && !o.onLog ? `\n--- log tail (exs logs ${jobId}) ---\n${tail}` : ''}`);
  }
  return {
    status: s.status === 'joined' ? 'joined' : 'built', key: s.key, jobId, artifact,
    artifactPath: await localPath(o, s.coordHost, artifact), ms: Date.now() - s.t0,
  };
}

/** Re-attach to a job by id (e.g. from a later MCP call). */
export async function attach(jobId: string, o: Pick<BuildOptions, 'api'>): Promise<Submitted> {
  const [v, health] = await Promise.all([o.api.json('GET', `/v1/jobs/${jobId}`), o.api.json('GET', '/v1/health')]);
  return { status: 'queued', key: v.job.key, jobId, coordHost: health.host, t0: v.job.createdAt };
}

export async function build(o: BuildOptions): Promise<BuildResult> {
  const s = await submit(o);
  return (await waitFor(s, o))!;
}
