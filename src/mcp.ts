// A stdio MCP server (newline-delimited JSON-RPC 2.0) exposing exs to agents: build, wait, status, logs.
import { createInterface } from 'node:readline';
import { Api } from './api.ts';
import { attach, submit, waitFor, type BuildResult, type Submitted } from './client.ts';
import { appIdOf } from './appid.ts';
import { localHostName, type Config } from './config.ts';
import { INSTRUCTIONS } from './instructions.ts';
import { VERSION } from './coordinator.ts';
import type { Platform, Variant } from './types.ts';

const DEFAULT_WAIT_S = 50; // under Codex's default 60 s tool timeout

const TOOLS = [
  {
    name: 'build',
    description: 'Build or reuse the iOS simulator .app / Android .apk of the Expo app at cwd (an app dir or a monorepo root). ' +
      'Returns {status: hit|built|joined, artifactPath, appId, key} when done, or {status: "building", jobId} if it is still running after wait_seconds: then call wait with that jobId. ' +
      'Never run expo run:ios, expo prebuild, pod install, xcodebuild or gradlew yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Absolute path of the app or monorepo root (your worktree).' },
        platform: { type: 'string', enum: ['ios', 'android'] },
        release: { type: 'boolean', description: 'JS-embedded release build (default: debug, loads JS from Metro).' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'App config env, e.g. {"APP_VARIANT":"dev"} for the ios:dev script.' },
        wait_seconds: { type: 'number', description: `How long to wait before returning "building" (default ${DEFAULT_WAIT_S}).` },
      },
      required: ['cwd', 'platform'],
    },
  },
  {
    name: 'wait',
    description: 'Wait for a build that build returned as "building". Same result shape as build.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' }, wait_seconds: { type: 'number' } },
      required: ['jobId'],
    },
  },
  {
    name: 'status',
    description: 'Workers (Macs), active builds and cache hit/miss counts of the exs build server.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'logs',
    description: 'The build log of a job (last `tail` lines, default 80).',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' }, tail: { type: 'number' } }, required: ['jobId'] },
  },
];

async function done(r: BuildResult) {
  return {
    status: r.status, artifactPath: r.artifactPath, appId: await appIdOf(r.artifactPath), key: r.key,
    jobId: r.jobId, seconds: Math.round(r.ms / 100) / 10,
    builtBy: r.artifact.builtBy, buildSeconds: Math.round(r.artifact.durationMs / 1000),
  };
}

export function startMcp(cfg: Config, input = process.stdin, output = process.stdout): Promise<void> {
  const api = new Api(cfg.coordinator, cfg.token);
  const base = { api, home: cfg.home, localHost: localHostName() };
  const send = (m: object) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);

  const finish = async (s: Submitted, waitS: number) => {
    const r = await waitFor(s, { ...base, timeoutMs: waitS * 1000 });
    if (r) return done(r);
    return { status: 'building', jobId: s.jobId, key: s.key, hint: `call wait with jobId ${s.jobId}; exs logs ${s.jobId} shows progress` };
  };

  const call = async (name: string, a: Record<string, unknown>): Promise<unknown> => {
    const waitS = typeof a.wait_seconds === 'number' ? a.wait_seconds : DEFAULT_WAIT_S;
    switch (name) {
      case 'build': {
        if (typeof a.cwd !== 'string' || !a.cwd.startsWith('/')) throw new Error('cwd must be an absolute path');
        if (a.platform !== 'ios' && a.platform !== 'android') throw new Error('platform must be ios or android');
        const s = await submit({
          ...base, cwd: a.cwd, platform: a.platform as Platform, variant: (a.release ? 'release' : 'debug') as Variant,
          env: (a.env ?? {}) as Record<string, string>, baseEnv: {},
        });
        return finish(s, waitS);
      }
      case 'wait': return finish(await attach(String(a.jobId), base), waitS);
      case 'status': return api.json('GET', '/v1/status');
      case 'logs': {
        const text = await api.text(`/v1/jobs/${encodeURIComponent(String(a.jobId))}/log`);
        return text.trimEnd().split('\n').slice(-(typeof a.tail === 'number' ? a.tail : 80)).join('\n');
      }
      default: throw new Error(`unknown tool ${name}`);
    }
  };

  const handle = async (m: { id?: number | string; method: string; params?: Record<string, unknown> }) => {
    if (m.id === undefined) return; // notifications
    try {
      switch (m.method) {
        case 'initialize':
          return send({ id: m.id, result: {
            protocolVersion: (m.params?.protocolVersion as string) ?? '2025-06-18',
            capabilities: { tools: {} }, serverInfo: { name: 'exs', version: VERSION }, instructions: INSTRUCTIONS,
          } });
        case 'ping': return send({ id: m.id, result: {} });
        case 'tools/list': return send({ id: m.id, result: { tools: TOOLS } });
        case 'tools/call': {
          const p = m.params as { name: string; arguments?: Record<string, unknown> };
          try {
            const out = await call(p.name, p.arguments ?? {});
            return send({ id: m.id, result: { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] } });
          } catch (e) {
            const code = (e as { cause?: { code?: string } }).cause?.code;
            const msg = code === 'ECONNREFUSED' ? 'the exs build server is not running (LaunchAgent dev.exs.daemon); tell the user' : (e as Error).message;
            return send({ id: m.id, result: { content: [{ type: 'text', text: msg }], isError: true } });
          }
        }
        default: return send({ id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
      }
    } catch (e) {
      send({ id: m.id, error: { code: -32603, message: (e as Error).message } });
    }
  };

  return new Promise((resolve) => {
    const rl = createInterface({ input });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let m;
      try { m = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error' } }); }
      void handle(m);
    });
    rl.on('close', () => resolve());
  });
}
