import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, lstatSync, readlinkSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Platform } from './types.ts';

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await run('git', args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return r.stdout;
}

/**
 * Fingerprint with the same @expo/fingerprint Expo itself would use for this project:
 * the project's own copy when installed (pinned by its lockfile), else ours.
 * Runs in a child process: app.config.ts reads process.env, and a long-lived process (the daemon,
 * the MCP server) must neither leak one build's env into another nor reuse a cached config module.
 */
export async function computeFingerprint(root: string, platform: Platform, env: Record<string, string> = {}): Promise<string> {
  const ext = extname(fileURLToPath(import.meta.url));
  const child = join(import.meta.dirname, `fingerprint-child${ext}`);
  const flags = ext === '.ts' ? ['--experimental-strip-types'] : [];
  const r = await run(process.execPath, ['--disable-warning=ExperimentalWarning', ...flags, child, root, platform], {
    cwd: root, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024,
  }).catch((e) => { throw new Error(`fingerprint failed in ${root}: ${(e.stderr || e.message).trim().split('\n').slice(-5).join('\n')}`); });
  const hash = r.stdout.trim().split('\n').pop() ?? '';
  if (!/^[0-9a-f]{40}$/.test(hash)) throw new Error(`fingerprint returned ${JSON.stringify(hash)}`);
  return hash;
}

const APP_CONFIGS = ['app.json', 'app.config.ts', 'app.config.js', 'app.config.mjs', 'app.config.cjs'];

function isApp(dir: string): boolean {
  return APP_CONFIGS.some((f) => existsSync(join(dir, f))) && existsSync(join(dir, 'package.json'));
}

/**
 * The Expo app for cwd: the nearest directory at or above it with an app config and package.json.
 * From a monorepo root, the single app below it (apps/*, packages/*, or one level down).
 */
export function findAppRoot(cwd: string): string {
  const start = resolve(cwd);
  for (let d = start; ; d = dirname(d)) {
    if (isApp(d)) return d;
    if (existsSync(join(d, '.git')) || dirname(d) === d) break;
  }
  const found: string[] = [];
  const scan = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      if (e.startsWith('.') || e === 'node_modules') continue;
      const p = join(dir, e);
      try { if (!lstatSync(p).isDirectory()) continue; } catch { continue; }
      if (isApp(p)) found.push(p); else scan(p, depth + 1);
    }
  };
  scan(start, 1);
  if (found.length === 1) return found[0];
  if (found.length > 1) throw new Error(`several Expo apps under ${start}: ${found.map((f) => relative(start, f)).join(', ')}. Run exs from the app's directory or pass --app <dir>.`);
  throw new Error(`no Expo app (app.json or app.config.*) at or above ${start}`);
}

/** Where sources are synced from: the git top level (a monorepo needs its workspace packages), else the app. */
export async function sourceRootOf(appRoot: string): Promise<string> {
  try { return realpathSync((await git(appRoot, ['rev-parse', '--show-toplevel'])).trim()); } catch { return realpathSync(appRoot); }
}

/** Env vars the app config can read that must travel with the build: APP_VARIANT, EXPO_PUBLIC_*, and package.json "exs.env". */
export function collectEnv(appRoot: string, base: Record<string, string | undefined> = process.env, extra: Record<string, string> = {}): Record<string, string> {
  let names: string[] = [];
  try { names = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')).exs?.env ?? []; } catch {}
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && (k === 'APP_VARIANT' || k.startsWith('EXPO_PUBLIC_') || names.includes(k))) out[k] = v;
  }
  return { ...out, ...extra };
}

/** Files that make up the project source: tracked + untracked-but-not-ignored, relative to root. */
export async function sourceFiles(root: string): Promise<string[]> {
  const outp = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']);
  const files = outp.split('\0').filter(Boolean);
  // ls-files lists deleted-but-tracked files too; drop those.
  return [...new Set(files)].filter((f) => {
    try { lstatSync(join(root, f)); return true; } catch { return false; }
  });
}

const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local', '.env.production', '.env.production.local'];

/**
 * Add the app's dotenv files: git ignores them, but Expo reads them when it bundles JS into a release build
 * (and app.config may read them), so the workspace needs the same ones as the worktree.
 */
export function withEnvFiles(root: string, appDir: string, files: string[]): string[] {
  const have = new Set(files);
  const out = [...files];
  for (const dir of new Set(['.', appDir])) {
    for (const f of ENV_FILES) {
      const rel = dir === '.' ? f : `${dir}/${f}`;
      if (!have.has(rel) && existsSync(join(root, rel))) { out.push(rel); have.add(rel); }
    }
  }
  return out;
}

/** Content hash of the given files (path + bytes, or symlink target). */
export async function sourceHash(root: string, files: string[]): Promise<string> {
  const h = createHash('sha256');
  for (const f of [...files].sort()) {
    const p = join(root, f);
    const st = lstatSync(p);
    h.update(`${f}\0`);
    if (st.isSymbolicLink()) h.update(`link:${readlinkSync(p)}`);
    else if (st.isFile()) {
      for await (const chunk of createReadStream(p)) h.update(chunk as Buffer);
    }
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * A stable id for "this app", shared by all worktrees and clones of it, so they share one workspace.
 * Identity = origin URL (or the repo's common git dir) + the app's path inside the repo.
 */
export async function projectId(root: string): Promise<string> {
  const abs = realpathSync(resolve(root));
  let identity = abs;
  try {
    const top = (await git(abs, ['rev-parse', '--show-toplevel'])).trim();
    const sub = relative(realpathSync(top), abs) || '.';
    let origin = '';
    try { origin = (await git(abs, ['config', '--get', 'remote.origin.url'])).trim(); } catch {}
    const common = origin || realpathSync(resolve(abs, (await git(abs, ['rev-parse', '--git-common-dir'])).trim()));
    identity = `${common}#${sub}`;
  } catch {}
  return `${projectName(abs)}-${createHash('sha256').update(identity).digest('hex').slice(0, 8)}`;
}

export function projectName(root: string): string {
  const pj = join(root, 'package.json');
  let name = basename(root);
  if (existsSync(pj)) {
    try { name = JSON.parse(readFileSync(pj, 'utf8')).name ?? name; } catch {}
  }
  return name.replace(/^@/, '').replace(/[^a-zA-Z0-9._-]+/g, '-');
}
