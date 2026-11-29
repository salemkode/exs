import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

type Entry = { size: number; mtimeMs: number; hash: string };

async function hashFile(p: string): Promise<string> {
  const h = createHash('sha1');
  for await (const chunk of createReadStream(p)) h.update(chunk as Buffer);
  return h.digest('hex');
}

async function* files(root: string, dir = root): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(root, p);
    else if (e.isFile()) yield p;
  }
}

/**
 * Give regenerated files whose bytes did not change their previous mtime back.
 * A clean `expo prebuild` and `pod install` rewrite the whole native dir (the Xcode project, codegen output,
 * Pods support files) with fresh mtimes, and Xcode would then recompile everything that includes them.
 * The manifest maps path -> size, mtime and content hash as of the previous build. Returns how many were restored.
 */
export async function stabilizeMtimes(dir: string, manifestPath: string): Promise<{ restored: number; files: number }> {
  let old: Record<string, Entry> = {};
  try { old = JSON.parse(await readFile(manifestPath, 'utf8')); } catch {}
  const next: Record<string, Entry> = {};
  let restored = 0;
  let n = 0;
  for await (const p of files(dir)) {
    n++;
    const rel = relative(dir, p);
    const st = await lstat(p);
    const o = old[rel];
    if (o && o.size === st.size && o.mtimeMs === st.mtimeMs) { next[rel] = o; continue; }
    const hash = await hashFile(p);
    if (o && o.size === st.size && o.hash === hash) {
      await utimes(p, st.atimeMs / 1000, o.mtimeMs / 1000);
      next[rel] = o;
      restored++;
    } else {
      next[rel] = { size: st.size, mtimeMs: (await lstat(p)).mtimeMs, hash };
    }
  }
  await writeFile(manifestPath, JSON.stringify(next));
  return { restored, files: n };
}
