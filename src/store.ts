import { existsSync } from 'node:fs';
import { rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Db } from './db.ts';
import type { ArtifactMeta } from './types.ts';
import { duBytes, move, tarCreate, tarExtract } from './fsutil.ts';

export interface StoredArtifact extends ArtifactMeta {
  path: string;
}

type Row = {
  key: string; project: string; project_name: string; platform: string; variant: string;
  fingerprint: string; toolchain: string; file: string; size: number; built_by: string;
  duration_ms: number; created_at: number; last_access: number;
};

/** Content-addressed artifact store: one directory per build key, never two copies. */
export class Store {
  readonly root: string;
  readonly db: Db;
  constructor(root: string, db: Db) {
    this.root = root;
    this.db = db;
  }

  dir(key: string): string {
    return join(this.root, key);
  }

  has(key: string): boolean {
    return this.get(key, false) !== null;
  }

  get(key: string, touch = true): StoredArtifact | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE key = ?').get(key) as Row | undefined;
    if (!row) return null;
    const path = join(this.dir(key), row.file);
    if (!existsSync(path)) {
      this.db.prepare('DELETE FROM artifacts WHERE key = ?').run(key);
      return null;
    }
    if (touch) this.db.prepare('UPDATE artifacts SET last_access = ? WHERE key = ?').run(Date.now(), key);
    return toMeta(row, path);
  }

  list(): StoredArtifact[] {
    const rows = this.db.prepare('SELECT * FROM artifacts ORDER BY last_access DESC').all() as Row[];
    return rows.map((r) => toMeta(r, join(this.dir(r.key), r.file)));
  }

  totalBytes(): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM artifacts').get() as { s: number };
    return r.s;
  }

  /** Move a built artifact (an .app dir or .apk file) into the store. */
  async putFromPath(key: string, src: string, meta: Omit<ArtifactMeta, 'size' | 'createdAt'>): Promise<StoredArtifact> {
    const size = await duBytes(src);
    const dest = join(this.dir(key), meta.file);
    await move(src, dest);
    return this.record(key, { ...meta, size, createdAt: Date.now() }, dest);
  }

  /** Store from an uploaded/downloaded tgz whose top-level entry is meta.file. */
  async putFromArchive(key: string, tgz: string, meta: Omit<ArtifactMeta, 'size' | 'createdAt'>): Promise<StoredArtifact> {
    const staging = join(this.root, `.in-${key}-${process.pid}-${Date.now()}`);
    await tarExtract(tgz, staging);
    const src = join(staging, meta.file);
    if (!existsSync(src)) {
      await rm(staging, { recursive: true, force: true });
      throw new Error(`archive does not contain ${meta.file}`);
    }
    const size = await duBytes(src);
    const dest = join(this.dir(key), meta.file);
    await move(src, dest);
    await move(tgz, join(this.dir(key), 'artifact.tgz')).catch(() => {});
    await rm(staging, { recursive: true, force: true });
    return this.record(key, { ...meta, size, createdAt: Date.now() }, dest);
  }

  private archiving = new Map<string, Promise<string>>();

  /** tgz of the artifact for remote clients; created once (concurrent callers share it), reused after. */
  archive(key: string): Promise<string> {
    const inflight = this.archiving.get(key);
    if (inflight) return inflight;
    const p = (async () => {
      const a = this.get(key);
      if (!a) throw new Error(`no artifact ${key}`);
      const tgz = join(this.dir(key), 'artifact.tgz');
      if (!existsSync(tgz)) {
        const tmp = `${tgz}.${process.pid}.${randomUUID()}.tmp`;
        await tarCreate(this.dir(key), [a.file], tmp);
        await move(tmp, tgz);
      }
      return tgz;
    })().finally(() => this.archiving.delete(key));
    this.archiving.set(key, p);
    return p;
  }

  async remove(key: string): Promise<void> {
    this.db.prepare('DELETE FROM artifacts WHERE key = ?').run(key);
    await rm(this.dir(key), { recursive: true, force: true });
  }

  /** LRU-evict until total size ≤ budget. Returns removed keys. */
  async evict(budgetBytes: number, protect: Set<string> = new Set()): Promise<string[]> {
    const removed: string[] = [];
    let total = this.totalBytes();
    const rows = this.db.prepare('SELECT key, size FROM artifacts ORDER BY last_access ASC').all() as { key: string; size: number }[];
    for (const r of rows) {
      if (total <= budgetBytes) break;
      if (protect.has(r.key)) continue;
      await this.remove(r.key);
      total -= r.size;
      removed.push(r.key);
    }
    return removed;
  }

  private async record(key: string, m: ArtifactMeta, path: string): Promise<StoredArtifact> {
    await mkdir(this.dir(key), { recursive: true });
    await writeFile(join(this.dir(key), 'meta.json'), JSON.stringify(m, null, 2));
    this.db.prepare(`INSERT OR REPLACE INTO artifacts
      (key, project, project_name, platform, variant, fingerprint, toolchain, file, size, built_by, duration_ms, created_at, last_access)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      key, m.project, m.projectName, m.platform, m.variant, m.fingerprint, m.toolchain, m.file, m.size,
      m.builtBy, m.durationMs, m.createdAt, Date.now());
    return { ...m, key, path };
  }
}

function toMeta(r: Row, path: string): StoredArtifact {
  return {
    key: r.key, project: r.project, projectName: r.project_name, platform: r.platform as ArtifactMeta['platform'],
    variant: r.variant as ArtifactMeta['variant'], fingerprint: r.fingerprint, toolchain: r.toolchain, file: r.file,
    size: r.size, builtBy: r.built_by, durationMs: r.duration_ms, createdAt: r.created_at, path,
  };
}
