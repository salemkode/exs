import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, realpathSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';

const run = promisify(execFile);

/** Build output that exs makes redundant, relative to an app root. */
export const PRUNABLE = ['ios/build', 'ios/Pods', 'android/app/build', 'android/build', 'android/.gradle', 'android/app/.cxx'];

const SKIP = new Set(['node_modules', '.git', 'Pods', 'build', 'dist', '.expo', 'vendor', 'DerivedData']);

export interface PruneItem { path: string; kb: number }

/** Never prune through a symlink out of the app, or anything git tracks (some projects commit Pods). */
async function safeToPrune(app: string, rel: string): Promise<boolean> {
  const real = relative(realpathSync(app), realpathSync(join(app, rel)));
  if (real !== rel) return false;
  try {
    const { stdout } = await run('git', ['ls-files', '--', rel], { cwd: app, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim() === '';
  } catch {
    return true; // not a git repo
  }
}

/** Find app roots (package.json + ios/ or android/) under roots, up to maxDepth, and their prunable build dirs. */
export async function findPrunable(roots: string[], maxDepth = 5): Promise<PruneItem[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((e) => e.name));
    if (names.has('package.json') && (names.has('ios') || names.has('android'))) {
      for (const p of PRUNABLE) if (existsSync(join(dir, p)) && (await safeToPrune(dir, p))) found.push(join(dir, p));
    }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || SKIP.has(e.name) || e.name.startsWith('.')) continue;
      if (e.name === 'ios' || e.name === 'android') continue;
      await walk(join(dir, e.name), depth + 1);
    }
  }
  for (const r of roots) await walk(r, 0);
  const items: PruneItem[] = [];
  for (const path of found) {
    const { stdout } = await run('du', ['-sk', path]).catch(() => ({ stdout: '0' }));
    items.push({ path, kb: Number(stdout.split('\t')[0]) || 0 });
  }
  return items.sort((a, b) => b.kb - a.kb);
}

export async function prune(items: PruneItem[]): Promise<void> {
  for (const i of items) await rm(i.path, { recursive: true, force: true });
}
