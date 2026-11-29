import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCoordinator, type CoordinatorOptions } from '../src/coordinator.ts';
import { Api } from '../src/api.ts';
import { tarCreate } from '../src/fsutil.ts';
import type { BuildRequest, WorkerCaps } from '../src/types.ts';

export const TOKEN = 'test-token';

export async function coordinator(over: Partial<CoordinatorOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'exs-coord-'));
  const c = await startCoordinator({ home, port: 0, listen: '127.0.0.1', token: TOKEN, minFreeDiskGB: 1, storeBudgetGB: 1, hostName: 'mac1', ...over });
  const api = new Api(c.url, TOKEN);
  // The daemon's local worker on mac1 (registered, not polling): lets mac1 clients use path sources.
  await api.json('POST', '/v1/workers/mac1/heartbeat', { host: 'mac1', caps: caps() });
  return { ...c, home, api };
}

export function caps(over: Partial<WorkerCaps> = {}): WorkerCaps {
  return { platforms: ['ios', 'android'], toolchain: { xcode: '27.1', java: '21', androidSdk: true }, slots: 1, cpus: 8, freeDiskGB: 100, warm: [], ...over };
}

export function req(over: Partial<BuildRequest> = {}): BuildRequest {
  return { project: 'app-1', projectName: 'app', platform: 'ios', variant: 'debug', fingerprint: 'fp1', toolchain: 'xcode-27.1', clientHost: 'mac1', ...over };
}

/** A tgz containing <name>/bin so it looks like an .app bundle. */
export async function appTgz(name = 'App.app'): Promise<string> {
  const d = mkdtempSync(join(tmpdir(), 'exs-art-'));
  mkdirSync(join(d, name));
  writeFileSync(join(d, name, 'bin'), 'binary');
  await tarCreate(d, [name], join(d, 'out.tgz'));
  return join(d, 'out.tgz');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
