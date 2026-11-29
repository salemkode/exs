import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS artifacts (
      key TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      project_name TEXT NOT NULL,
      platform TEXT NOT NULL,
      variant TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      toolchain TEXT NOT NULL,
      file TEXT NOT NULL,
      size INTEGER NOT NULL,
      built_by TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_access INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      project TEXT NOT NULL,
      project_name TEXT NOT NULL,
      platform TEXT NOT NULL,
      variant TEXT NOT NULL,
      toolchain TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      source_hash TEXT,
      state TEXT NOT NULL,
      worker_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      source_kind TEXT,
      source_path TEXT,
      client_host TEXT NOT NULL,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_key_state ON jobs(key, state);
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      caps TEXT NOT NULL,
      last_seen INTEGER NOT NULL,
      online INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stats (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  `);
  for (const col of ['app_dir TEXT', 'env TEXT']) {
    try { db.exec(`ALTER TABLE jobs ADD COLUMN ${col}`); } catch {} // already there
  }
  return db;
}

export function bump(db: Db, name: string, by = 1): void {
  db.prepare('INSERT INTO stats(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = value + ?').run(name, by, by);
}

export function stats(db: Db): Record<string, number> {
  const rows = db.prepare('SELECT name, value FROM stats').all() as { name: string; value: number }[];
  return Object.fromEntries(rows.map((r) => [r.name, r.value]));
}
