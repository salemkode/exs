import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface Config {
  home: string;
  port: number;
  /** Interface the coordinator binds to. 0.0.0.0 or a Tailscale IP to accept other Macs. */
  listen: string;
  token: string;
  /** Coordinator URL clients and workers talk to. */
  coordinator: string;
  workerId: string;
  storeBudgetGB: number;
  workspaceBudgetGB: number;
  minFreeDiskGB: number;
  slots: number;
  /** Run a local worker inside `exs daemon`. */
  localWorker: boolean;
}

const DEFAULTS = {
  port: 7787,
  listen: '127.0.0.1',
  storeBudgetGB: 20,
  workspaceBudgetGB: 40,
  minFreeDiskGB: 10,
  slots: 1,
  localWorker: true,
};

export function configHome(env: Record<string, string | undefined> = process.env, userHome = homedir()) {
  const current = join(userHome, '.exs');
  const legacy = join(userHome, '.expo-server');
  return env.EXS_HOME ?? (!existsSync(current) && existsSync(legacy) ? legacy : current);
}

export function loadConfig(env: Record<string, string | undefined> = process.env, initialize = true): Config {
  const home = configHome(env);
  const file = join(home, 'config.json');
  let stored: Partial<Config> = {};
  if (existsSync(file)) stored = JSON.parse(readFileSync(file, 'utf8'));
  if (!stored.token && initialize) {
    mkdirSync(home, { recursive: true });
    stored.token = randomBytes(24).toString('hex');
    writeFileSync(file, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600 });
  }
  const merged = { ...DEFAULTS, ...stored };
  const port = Number(env.EXS_PORT ?? merged.port);
  return {
    ...merged,
    home,
    port,
    token: env.EXS_TOKEN ?? merged.token ?? '',
    coordinator: env.EXS_COORDINATOR ?? stored.coordinator ?? `http://127.0.0.1:${port}`,
    workerId: stored.workerId ?? localHostName(),
  };
}

export function saveConfigPatch(home: string, patch: Record<string, unknown>): void {
  const file = join(home, 'config.json');
  const cur = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  writeFileSync(file, JSON.stringify({ ...cur, ...patch }, null, 2) + '\n', { mode: 0o600 });
}

/** Short host name used to match clients, workers and the coordinator on the same machine. */
export function localHostName(): string {
  return hostname().replace(/\.local$/, '');
}
