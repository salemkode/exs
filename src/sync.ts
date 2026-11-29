import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, readlink, rm, rmdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';

const MANIFEST = '.exs-manifest.json';

export interface SyncResult { copied: number; deleted: number; total: number }

function checkRel(f: string): string {
  const n = normalize(f);
  if (n.startsWith('..') || n.startsWith(sep) || n === MANIFEST) throw new Error(`path outside the project: ${f}`);
  return n;
}

/**
 * Mirror exactly `files` from src into dest. Only files this function synced earlier are ever deleted
 * (tracked in a manifest), so generated native dirs, Pods, node_modules and build output in dest survive.
 * mtimes are preserved so Xcode and Gradle incremental builds stay valid. Copies use APFS clones when possible.
 */
export async function syncTree(src: string, files: string[], dest: string): Promise<SyncResult> {
  const list = [...new Set(files.map(checkRel))];
  await mkdir(dest, { recursive: true });
  const manifestPath = join(dest, MANIFEST);
  let prev: string[] = [];
  try { prev = JSON.parse(await readFile(manifestPath, 'utf8')); } catch {}

  const keep = new Set(list);
  let deleted = 0;
  const dirs = new Set<string>();
  for (const f of prev) {
    if (keep.has(f)) continue;
    await rm(join(dest, f), { force: true, recursive: true });
    deleted++;
    for (let d = dirname(f); d !== '.'; d = dirname(d)) dirs.add(d);
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    await rmdir(join(dest, d)).catch(() => {});
  }

  let copied = 0;
  for (const f of list) {
    const s = join(src, f), d = join(dest, f);
    const ss = await lstat(s);
    const ds = await lstat(d).catch(() => null);
    if (ss.isSymbolicLink()) {
      const target = await readlink(s);
      if (ds?.isSymbolicLink() && (await readlink(d)) === target) continue;
      if (ds) await rm(d, { recursive: true, force: true });
      await mkdir(dirname(d), { recursive: true });
      await symlink(target, d);
      copied++;
      continue;
    }
    if (!ss.isFile()) continue;
    if (ds?.isFile() && ds.size === ss.size) {
      if (Math.abs(ds.mtimeMs - ss.mtimeMs) < 1) continue;
      // Same bytes from another worktree (different checkout time): keep the workspace's copy and its mtime,
      // or Xcode/Gradle would recompile every native source on each worktree switch.
      if (ss.size <= 8 * 1024 * 1024 && (await readFile(s)).equals(await readFile(d))) continue;
    }
    if (ds) await rm(d, { recursive: true, force: true });
    await ensureDir(dest, dirname(f));
    await copyFile(s, d, constants.COPYFILE_FICLONE);
    await utimes(d, ss.atimeMs / 1000, ss.mtimeMs / 1000);
    copied++;
  }
  await writeFile(manifestPath, JSON.stringify(list));
  return { copied, deleted, total: list.length };
}

/** mkdir -p, replacing any non-directory in the way (a file that became a directory). */
async function ensureDir(root: string, rel: string): Promise<void> {
  if (rel === '.' || rel === '') return;
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    const st = await lstat(cur).catch(() => null);
    if (st && !st.isDirectory()) await rm(cur, { force: true });
    if (!st || !st.isDirectory()) await mkdir(cur);
  }
}

/** All files and symlinks under root, relative to root. */
export async function walkFiles(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const p = rel ? join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...(await walkFiles(root, p)));
    else if (e.isFile() || e.isSymbolicLink()) out.push(p);
  }
  return out;
}
