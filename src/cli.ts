#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfigPatch, localHostName, type Config } from './config.ts';
import { Api } from './api.ts';
import { build, findProjectRoot } from './client.ts';
import { startCoordinator, VERSION } from './coordinator.ts';
import { startWorker } from './worker.ts';
import { computeFingerprint } from './fingerprint.ts';
import { buildKey } from './key.ts';
import { detectToolchain, toolchainFor } from './toolchain.ts';
import { findPrunable, prune } from './prune.ts';
import { installAgent, uninstallAgent, agentEnv, stableNode } from './launchd.ts';
import { INSTRUCTIONS } from './instructions.ts';
import { startMcp } from './mcp.ts';
import { runHook } from './guard.ts';
import { setup } from './setup.ts';
import { appIdOf } from './appid.ts';
import { installArtifact } from './simlock.ts';
import { doctor } from './doctor.ts';
import type { Platform, Variant } from './types.ts';

const HELP = `exs ${VERSION}: fingerprinted native builds for Expo / React Native

  exs build   [ios|android] [--release] [--env K=V] [--logs] [--json]  build or reuse the native binary for this app
  exs install [ios|android] [--port P] [--device ID] [--no-launch]    build/reuse, install + launch on a simulator or emulator (--port: open Metro P)
  exs run     [ios|android] [--release] [-- <expo run args>]          build/reuse, then expo run --binary (your own simulator)
  exs fingerprint [ios|android]                           print the fingerprint and build key
  exs status                                              workers, active builds, cache stats
  exs artifacts                                           list stored builds
  exs logs <jobId>                                        print a build log
  exs prune [--delete] [dirs...]                          find build folders below the current or supplied directories
  exs daemon                                              run coordinator + local worker (foreground)
  exs worker [--coordinator URL --token T]                run a worker for a remote coordinator (other Macs)
  exs install-agent [--worker]                            install the LaunchAgent (daemon, or worker with --worker)
  exs uninstall-agent
  exs config [key value]                                  show or set config (listen, port, storeBudgetGB, ...)

  exs instructions                                        the rules agents follow (also sent by the MCP server)
  exs mcp                                                 stdio MCP server for agents: build, wait, status, logs
  exs setup [--dry-run] [--uninstall]                     connect or disconnect Claude Code and Codex
  exs doctor [ios|android]                               check runtime, build tools and available workers
  exs hook                                                PreToolUse guard (reads the hook payload on stdin)
`;

function api(cfg: Config): Api {
  return new Api(cfg.coordinator, cfg.token);
}

function platformArg(positionals: string[]): Platform {
  const p = positionals[0] ?? 'ios';
  if (p !== 'ios' && p !== 'android') throw new Error(`platform must be ios or android, got ${p}`);
  return p;
}

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

async function cmdBuild(cfg: Config, argv: string[], then: 'print' | 'run' | 'install'): Promise<void> {
  const thenRun = then === 'run';
  const dash = argv.indexOf('--');
  const passthrough = dash >= 0 ? argv.slice(dash + 1) : [];
  const { values, positionals } = parseArgs({
    args: dash >= 0 ? argv.slice(0, dash) : argv, allowPositionals: true,
    options: {
      release: { type: 'boolean' }, logs: { type: 'boolean' }, json: { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' }, cwd: { type: 'string' },
      env: { type: 'string', multiple: true }, device: { type: 'string' }, 'no-launch': { type: 'boolean' }, port: { type: 'string' },
    },
  });
  const env: Record<string, string> = {};
  for (const kv of values.env ?? []) {
    const i = kv.indexOf('=');
    if (i <= 0) throw new Error(`--env needs KEY=VALUE, got ${kv}`);
    env[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const platform = platformArg(positionals);
  const variant: Variant = values.release ? 'release' : 'debug';
  const status = (s: string) => { if (!values.quiet && !values.json) process.stderr.write(`exs: ${s}\n`); };
  const r = await build({
    cwd: values.cwd ?? process.cwd(), platform, variant, api: api(cfg), home: cfg.home, localHost: localHostName(), env,
    onStatus: status, onLog: values.logs ? (s) => process.stderr.write(s) : undefined,
  });
  const secs = (r.ms / 1000).toFixed(1);
  const appId = await appIdOf(r.artifactPath);
  if (values.json) console.log(JSON.stringify({ ...r, appId }, null, 2));
  else {
    status(r.status === 'hit' ? `reused ${r.key} in ${secs}s (built ${ago(r.artifact.createdAt)} by ${r.artifact.builtBy})` : `built ${r.key} in ${secs}s`);
    if (then === 'print') console.log(r.artifactPath);
  }
  if (then === 'install') {
    const d = await installArtifact(platform, r.artifactPath, appId, { device: values.device, launch: !values['no-launch'], port: values.port ? Number(values.port) : undefined, say: status });
    if (!values.json) console.log(`${appId ?? r.artifactPath} on ${d}`);
  }
  if (thenRun) {
    const root = findProjectRoot(values.cwd ?? process.cwd());
    const args = ['expo', `run:${platform}`, '--binary', r.artifactPath, ...passthrough];
    status(`npx ${args.join(' ')}`);
    const child = spawn('npx', args, { cwd: root, stdio: 'inherit' });
    await new Promise<void>((res, rej) => child.on('close', (c) => (c === 0 ? res() : rej(new Error(`expo run exited ${c}`)))));
  }
}

async function cmdStatus(cfg: Config): Promise<void> {
  const s = await api(cfg).json('GET', '/v1/status');
  console.log(`coordinator ${cfg.coordinator} (${s.host}, exs ${s.version})`);
  console.log(`cache: ${s.store.artifacts} builds, ${gb(s.store.bytes)} of ${gb(s.store.budgetBytes)} · hits ${s.stats.hits} · misses ${s.stats.misses} · joined ${s.stats.joins}`);
  console.log('\nworkers:');
  for (const w of s.workers) {
    const tc = [w.caps.toolchain.xcode && `xcode ${w.caps.toolchain.xcode}`, w.caps.toolchain.java && w.caps.toolchain.androidSdk && `java ${w.caps.toolchain.java}`].filter(Boolean).join(', ');
    console.log(`  ${w.online ? '●' : '○'} ${w.id.padEnd(18)} ${w.online ? (w.running ? `building (${w.running}/${w.caps.slots})` : 'idle') : `offline, seen ${ago(w.lastSeen)}`}` +
      ` · ${w.caps.platforms.join('+') || 'no platforms'} · ${tc} · ${w.caps.cpus} cpus · ${w.caps.freeDiskGB} GB free · ${w.caps.warm.length} warm`);
  }
  if (!s.workers.length) console.log('  (none)');
  console.log('\nactive builds:');
  for (const j of s.active) console.log(`  ${j.id} ${j.projectName} ${j.platform}/${j.variant} ${j.state}${j.workerId ? ` on ${j.workerId}` : ''} · ${ago(j.createdAt)}`);
  if (!s.active.length) console.log('  (none)');
}

async function cmdArtifacts(cfg: Config): Promise<void> {
  const { artifacts } = await api(cfg).json('GET', '/v1/artifacts');
  for (const a of artifacts) {
    console.log(`${a.key}  ${a.projectName.padEnd(20)} ${`${a.platform}/${a.variant}`.padEnd(14)} ${(a.size / 1e6).toFixed(0).padStart(5)} MB  ${a.toolchain.padEnd(12)} built ${ago(a.createdAt)} by ${a.builtBy} in ${Math.round(a.durationMs / 1000)}s`);
  }
  if (!artifacts.length) console.log('(no builds stored yet)');
}

async function cmdFingerprint(positionals: string[]): Promise<void> {
  const platform = platformArg(positionals);
  const root = findProjectRoot(process.cwd());
  const fp = await computeFingerprint(root, platform);
  const tc = toolchainFor(platform, await detectToolchain());
  console.log(`fingerprint ${fp}`);
  if (tc) console.log(`debug key   ${buildKey({ fingerprint: fp, platform, variant: 'debug', toolchain: tc })} (${tc})`);
}

async function cmdPrune(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { delete: { type: 'boolean' } } });
  const roots = positionals.length ? positionals.map((p) => resolve(p)) : [process.cwd()];
  process.stderr.write(`scanning ${roots.join(', ')}\n`);
  const items = await findPrunable(roots);
  let total = 0;
  for (const i of items) { total += i.kb; console.log(`${(i.kb / 1024 / 1024).toFixed(2).padStart(7)} GB  ${i.path}`); }
  console.log(`${(total / 1024 / 1024).toFixed(2)} GB in ${items.length} build folders`);
  if (values.delete) { await prune(items); console.log('deleted. Builds now go through exs, so these are not recreated per worktree.'); }
  else if (items.length) console.log('dry run: pass --delete to remove them');
}

async function cmdDaemon(cfg: Config): Promise<void> {
  const host = localHostName();
  const c = await startCoordinator({
    home: cfg.home, port: cfg.port, listen: cfg.listen, token: cfg.token, minFreeDiskGB: cfg.minFreeDiskGB,
    storeBudgetGB: cfg.storeBudgetGB, hostName: host,
  });
  console.log(`[exs] coordinator ${VERSION} listening on ${cfg.listen}:${cfg.port} (${c.url})`);
  const w = cfg.localWorker
    ? startWorker({ home: cfg.home, coordinator: c.url, token: cfg.token, id: cfg.workerId, host, slots: cfg.slots, local: true, workspaceBudgetGB: cfg.workspaceBudgetGB })
    : null;
  if (w) console.log(`[exs] local worker ${cfg.workerId} started`);
  const stop = async () => { console.log('[exs] shutting down'); await w?.stop(); await c.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

async function cmdWorker(cfg: Config, argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { coordinator: { type: 'string' }, token: { type: 'string' } } });
  if (values.coordinator || values.token) {
    saveConfigPatch(cfg.home, { ...(values.coordinator && { coordinator: values.coordinator }), ...(values.token && { token: values.token }) });
    cfg = loadConfig();
  }
  const w = startWorker({
    home: cfg.home, coordinator: cfg.coordinator, token: cfg.token, id: cfg.workerId, host: localHostName(),
    slots: cfg.slots, local: false, workspaceBudgetGB: cfg.workspaceBudgetGB,
  });
  console.log(`[exs] worker ${cfg.workerId} polling ${cfg.coordinator}`);
  const stop = async () => { await w.stop(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

async function cmdConfig(cfg: Config, positionals: string[]): Promise<void> {
  if (positionals.length >= 2) {
    const [k, raw] = positionals;
    const v = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
    saveConfigPatch(cfg.home, { [k]: v });
    console.log(`set ${k} = ${JSON.stringify(v)} (restart the daemon: exs install-agent)`);
    return;
  }
  console.log(JSON.stringify({ ...cfg, token: `${cfg.token.slice(0, 6)}…` }, null, 2));
  console.log(`\nfull token: exs config token-print`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'instructions': process.stdout.write(INSTRUCTIONS); return;
    case 'hook': return runHook();
    case 'setup': {
      const { values } = parseArgs({ args: rest, options: { 'dry-run': { type: 'boolean' }, uninstall: { type: 'boolean' } } });
      const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'exs');
      const r = await setup(bin, undefined, { dryRun: values['dry-run'], uninstall: values.uninstall });
      for (const d of r.done) console.log(values['dry-run'] ? `would ${d}` : `✓ ${d}`);
      for (const d of r.skipped) console.log(`· ${d}`);
      if (r.done.length && !values['dry-run']) console.log('Restart running agent sessions to apply these changes.');
      return;
    }
    case 'doctor': {
      if (rest.length > 1) throw new Error('usage: exs doctor [ios|android]');
      const checks = await doctor(rest.length ? platformArg(rest) : undefined);
      for (const { name, ok, detail, fix } of checks) console.log(`${ok ? '✓' : '✗'} ${name} · ${detail}${ok ? '' : ` · ${fix}`}`);
      if (checks.some(({ ok, blocking }) => !ok && blocking)) process.exitCode = 1;
      return;
    }
    case 'fingerprint': return cmdFingerprint(rest);
    case 'prune': return cmdPrune(rest);
    case 'uninstall-agent': {
      const removed = await uninstallAgent();
      console.log(removed.length ? removed.map((p) => `removed ${p}`).join('\n') : 'no LaunchAgent installed');
      return;
    }
    case undefined: case 'help': case '--help': case '-h':
      process.stdout.write(HELP);
      return;
  }
  const cfg = loadConfig();
  switch (cmd) {
    case 'build': return cmdBuild(cfg, rest, 'print');
    case 'run': return cmdBuild(cfg, rest, 'run');
    case 'install': return cmdBuild(cfg, rest, 'install');
    case 'mcp': return startMcp(cfg);
    case 'status': return cmdStatus(cfg);
    case 'artifacts': return cmdArtifacts(cfg);
    case 'logs': {
      if (!rest[0]) throw new Error('usage: exs logs <jobId>');
      process.stdout.write(await api(cfg).text(`/v1/jobs/${rest[0]}/log`));
      return;
    }
    case 'daemon': return cmdDaemon(cfg);
    case 'worker': return cmdWorker(cfg, rest);
    case 'install-agent': {
      const role = rest.includes('--worker') ? 'worker' : 'daemon';
      const cli = fileURLToPath(import.meta.url);
      const { path: p, replaced } = await installAgent({ node: stableNode(), cli, role, home: cfg.home, env: agentEnv() });
      if (replaced.length) console.log(`replaced ${replaced.join(', ')} (one exs service per Mac: the daemon already runs a local worker)`);
      console.log(`installed ${p} (${role}); logs: ${join(cfg.home, 'logs', `${role}.log`)}`);
      return;
    }
    case 'config':
      if (rest[0] === 'token-print') { console.log(cfg.token); return; }
      return cmdConfig(cfg, rest);
    default:
      throw new Error(`unknown command ${cmd}\n\n${HELP}`);
  }
}

main().catch((e) => {
  const code = (e as { cause?: { code?: string } }).cause?.code;
  if (code === 'ECONNREFUSED') {
    console.error('exs: the build server is not running. Start it with `exs install-agent` (or `exs daemon` in a terminal).');
  } else {
    console.error(`exs: ${(e as Error).message}`);
  }
  process.exit(1);
});
