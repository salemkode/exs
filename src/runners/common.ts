import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { JobView } from '../types.ts';

export interface RunOpts {
  cwd: string; env?: Record<string, string>; log: (s: string) => void; signal?: AbortSignal;
  /** Directory to record running process groups in, so a restarted worker can kill leftovers. */
  pidDir?: string;
  /** SIGTERM → SIGKILL grace on cancel (default 10 s). */
  killGraceMs?: number;
}

export interface RunnerCtx {
  job: JobView;
  /** Workspace root: <home>/work/<project>/<platform> */
  ws: string;
  /** Synced source root (the git top level: the whole monorepo when the app is a package in one). */
  src: string;
  /** The app inside src (src itself unless monorepo): native dirs and app config live here. */
  app: string;
  /** Hash of everything that decides installed JS dependencies (see depsHash). */
  deps: string;
  /** Environment for every build command (buildEnv + the job's app env). */
  env: Record<string, string>;
  /** Empty dir to put the final artifact in. */
  out: string;
  /** True when the native dir is generated (expo prebuild), false for bare projects. */
  cng: boolean;
  log: (s: string) => void;
  signal: AbortSignal;
  pidDir?: string;
}

export type Runner = (ctx: RunnerCtx) => Promise<{ artifactPath: string }>;

export function buildEnv(extra: Record<string, string> = {}, base: Record<string, string | undefined> = process.env): Record<string, string> {
  const javaBin = base.JAVA_HOME ? [join(base.JAVA_HOME, 'bin')] : [];
  const path = [...javaBin, '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.bun/bin'), base.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'].join(':');
  const androidHome = base.ANDROID_HOME ?? base.ANDROID_SDK_ROOT ?? join(homedir(), 'Library/Android/sdk');
  return {
    ...(base as Record<string, string>),
    PATH: path,
    LANG: base.LANG ?? 'en_US.UTF-8',
    LC_ALL: base.LC_ALL ?? 'en_US.UTF-8',
    CI: '1',
    EXPO_NO_TELEMETRY: '1',
    RCT_NO_LAUNCH_PACKAGER: '1',
    ANDROID_HOME: androidHome,
    ...extra,
  };
}

/** Run a command, stream its output to log, and throw with the output's tail on failure. */
export function runCmd(cmd: string, args: string[], o: RunOpts): Promise<void> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new Error('cancelled'));
    o.log(`$ ${cmd} ${args.join(' ')}\n`);
    const started = Date.now();
    const p = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? buildEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const pidFile = o.pidDir && p.pid ? join(o.pidDir, String(p.pid)) : null;
    if (pidFile) { try { mkdirSync(o.pidDir!, { recursive: true }); writeFileSync(pidFile, cmd); } catch {} }
    const tail: string[] = [];
    const onData = (d: Buffer) => {
      const s = d.toString('utf8');
      o.log(s);
      tail.push(...s.split('\n'));
      if (tail.length > 60) tail.splice(0, tail.length - 60);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    let hard: NodeJS.Timeout | undefined;
    const kill = () => {
      try { process.kill(-p.pid!, 'SIGTERM'); } catch {}
      hard = setTimeout(() => { try { process.kill(-p.pid!, 'SIGKILL'); } catch {} }, o.killGraceMs ?? 10_000);
    };
    o.signal?.addEventListener('abort', kill, { once: true });
    p.on('error', (e) => reject(e));
    p.on('close', (code, sig) => {
      o.signal?.removeEventListener('abort', kill);
      clearTimeout(hard);
      if (pidFile) rmSync(pidFile, { force: true });
      if (code === 0) {
        o.log(`exs: ${cmd} ${args[0] ?? ''} took ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
        return resolve();
      }
      if (o.signal?.aborted) return reject(new Error('cancelled'));
      reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')} exited ${code ?? sig}\n${tail.join('\n').trim().split('\n').slice(-25).join('\n')}`));
    });
  });
}

export function sha(...parts: (string | Buffer)[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
}

export function fileOr(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

export interface WsState { depsHash?: string; podsHash?: string; built?: boolean; lastUsed?: number }

export async function readState(ws: string): Promise<WsState> {
  try { return JSON.parse(await readFile(join(ws, 'state.json'), 'utf8')); } catch { return {}; }
}

export async function writeState(ws: string, patch: WsState): Promise<void> {
  await writeFile(join(ws, 'state.json'), JSON.stringify({ ...(await readState(ws)), ...patch }, null, 2));
}

const LOCKS = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/** The directory to install dependencies in: the nearest one from the app up to the source root with a lockfile. */
export function lockfileRoot(app: string, root: string): string {
  for (let d = app; ; d = dirname(d)) {
    if (LOCKS.some((l) => existsSync(join(d, l)))) return d;
    if (d === root || dirname(d) === d) return app;
  }
}

export function installCommand(src: string): [string, string[]] {
  if (existsSync(join(src, 'pnpm-lock.yaml'))) return ['pnpm', ['install', '--frozen-lockfile']];
  if (existsSync(join(src, 'bun.lock')) || existsSync(join(src, 'bun.lockb'))) return ['bun', ['install', '--frozen-lockfile']];
  if (existsSync(join(src, 'yarn.lock'))) {
    return existsSync(join(src, '.yarnrc.yml')) ? ['yarn', ['install', '--immutable']] : ['yarn', ['install', '--frozen-lockfile']];
  }
  if (existsSync(join(src, 'package-lock.json'))) return ['npm', ['ci', '--no-audit', '--no-fund']];
  return ['npm', ['install', '--no-audit', '--no-fund']];
}

function withoutScripts(pj: string): string {
  // expo prebuild rewrites "scripts", which must not trigger installs or pod installs.
  try { const { scripts: _s, ...rest } = JSON.parse(pj); return JSON.stringify(rest); } catch { return pj; }
}

/**
 * What decides the installed node_modules: every package.json (minus "scripts"), every lockfile and every
 * patch in the source. With no file list, only the ones at the root of src.
 */
export async function depsHash(src: string, files?: string[]): Promise<string> {
  if (!files) {
    files = ['package.json', ...LOCKS];
    const patches = join(src, 'patches');
    if (existsSync(patches)) for (const f of await readdir(patches)) files.push(`patches/${f}`);
  }
  const parts: string[] = [];
  for (const f of [...files].sort()) {
    const base = f.split('/').pop()!;
    const relevant = base === 'package.json' || LOCKS.includes(base) || f.startsWith('patches/') || f.includes('/patches/');
    if (!relevant || f.includes('node_modules/')) continue;
    const body = fileOr(join(src, f));
    parts.push(f, base === 'package.json' ? withoutScripts(body) : body);
  }
  return sha(...parts);
}

/** Install JS dependencies only when the deps hash changed (or node_modules is missing). */
export async function installDepsIfChanged(root: string, ws: string, log: (s: string) => void, signal: AbortSignal, hash?: string, env?: Record<string, string>): Promise<boolean> {
  const h = hash ?? await depsHash(root);
  const st = await readState(ws);
  if (st.depsHash === h && existsSync(join(root, 'node_modules'))) { log('dependencies unchanged, skipping install\n'); return false; }
  const [cmd, args] = installCommand(root);
  await runCmd(cmd, args, { cwd: root, log, signal, env });
  await writeState(ws, { depsHash: h, podsHash: undefined });
  return true;
}

/** APFS clone copy (instant, no extra space) of a file or directory. */
export function cloneCopy(from: string, to: string, o: RunOpts): Promise<void> {
  return runCmd('cp', ['-cR', from, to], { ...o, log: () => {} });
}

/** Flags that make `expo prebuild` keep (clean=false) or recreate (clean=true) native dirs, for this CLI's help text. */
export function prebuildFlags(help: string, clean: boolean): string[] {
  const cleansByDefault = /--no-clean\b/.test(help);
  if (cleansByDefault) return clean ? [] : ['--no-clean'];
  return clean ? ['--clean'] : [];
}

/** Kill process groups a previous worker process left running (crash, SIGKILL). Returns how many were signalled. */
export async function killStale(pidDir: string): Promise<number> {
  if (!existsSync(pidDir)) return 0;
  let n = 0;
  for (const f of readdirSync(pidDir)) {
    const pid = Number(f);
    if (Number.isInteger(pid) && pid > 1) {
      try { process.kill(-pid, 'SIGKILL'); n++; } catch {}
    }
    rmSync(join(pidDir, f), { force: true });
  }
  return n;
}

/** Move `rels` (relative to root) aside while fn runs, then put them back, replacing whatever fn created there. */
export async function preserveDuring(root: string, rels: string[], fn: () => Promise<void>): Promise<void> {
  const keep = join(root, '..', `.exs-preserve-${process.pid}`);
  await rm(keep, { recursive: true, force: true });
  const moved: string[] = [];
  for (const rel of rels) {
    if (!existsSync(join(root, rel))) continue;
    await mkdir(join(keep, rel, '..'), { recursive: true });
    await rename(join(root, rel), join(keep, rel));
    moved.push(rel);
  }
  try {
    await fn();
  } finally {
    for (const rel of moved) {
      await rm(join(root, rel), { recursive: true, force: true });
      await mkdir(join(root, rel, '..'), { recursive: true });
      await rename(join(keep, rel), join(root, rel));
    }
    await rm(keep, { recursive: true, force: true });
  }
}

const helpCache = new Map<string, string>();

/** Build caches inside the native dirs that survive a clean prebuild (they are inputs-addressed, not config output). */
const PRESERVE = {
  ios: ['ios/Pods', 'ios/Podfile.lock'],
  android: ['android/.gradle', 'android/build', 'android/app/build', 'android/app/.cxx'],
};

/**
 * `expo prebuild` with a clean native dir, so output from removed plugins/config never leaks into a
 * binary stored under a key that does not describe it. Pods and Gradle caches are kept across it.
 */
export async function prebuild(ctx: RunnerCtx, platform: 'ios' | 'android'): Promise<void> {
  let help = helpCache.get(ctx.app);
  if (help === undefined) {
    help = '';
    await runCmd('npx', ['expo', 'prebuild', '--help'], { cwd: ctx.app, log: (s) => { help += s; }, signal: ctx.signal, env: ctx.env }).catch(() => {});
    helpCache.set(ctx.app, help);
  }
  await preserveDuring(ctx.app, PRESERVE[platform], () =>
    runCmd('npx', ['expo', 'prebuild', '--platform', platform, '--no-install', ...prebuildFlags(help!, true)],
      { cwd: ctx.app, log: ctx.log, signal: ctx.signal, pidDir: ctx.pidDir, env: ctx.env }));
}
