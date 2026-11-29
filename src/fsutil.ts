import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { rename, rm, cp, mkdir, lstat, readdir, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const run = promisify(execFile);

export async function duBytes(path: string): Promise<number> {
  const st = await lstat(path).catch(() => null);
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const e of await readdir(path)) total += await duBytes(join(path, e));
  return total;
}

/** Move src → dest; falls back to copy+delete across filesystems. */
export async function move(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  await rm(dest, { recursive: true, force: true });
  try {
    await rename(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    await cp(src, dest, { recursive: true, verbatimSymlinks: true });
    await rm(src, { recursive: true, force: true });
  }
}

export async function tarCreate(cwd: string, entries: string[], out: string): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  await run('tar', ['-czf', out, '-C', cwd, ...entries], { maxBuffer: 64 * 1024 * 1024 });
}

/** tar the given relative file list (from stdin, NUL separated) to out. */
export async function tarFiles(cwd: string, files: string[], out: string): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const p = spawn('tar', ['--null', '-czf', out, '-C', cwd, '-T', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar failed: ${err}`))));
    p.stdin.end(files.join('\0') + '\0');
  });
}

export async function tarExtract(file: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  await run('tar', ['-xzf', file, '-C', dest], { maxBuffer: 64 * 1024 * 1024 });
}

export async function freeDiskGB(path: string): Promise<number> {
  const s = await statfs(path);
  return (s.bavail * s.bsize) / 1024 ** 3;
}
