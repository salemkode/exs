import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { Api } from './api.ts';
import { configHome, loadConfig, localHostName } from './config.ts';
import { freeDiskGB } from './fsutil.ts';
import { agentStatus } from './setup.ts';
import { androidSdkPath, javaCommand, toolchainFor } from './toolchain.ts';
import type { Platform, Toolchain, WorkerCaps } from './types.ts';

const run = promisify(execFile);
const pkg: { engines: { node: string } } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const engine = pkg.engines.node;

export function supportedNode(version: string) {
  const [major, minor] = version.split('.').map(Number);
  return major >= 24 || (major === 22 && minor >= 13);
}

export function doctorChecks(d: {
  node: string;
  toolchain: Toolchain;
  sdkPath: string;
  pods: string | null;
  coordinator: string;
  reachable: boolean;
  configMode: number | null;
  configProblem?: string;
  disk: number | null;
  minDisk: number;
  dataHome: string;
  dataSource: string;
  simlock: boolean;
  agents: ReturnType<typeof agentStatus>;
  ready: Record<Platform, boolean>;
}, platform?: Platform) {
  const ios = d.ready.ios;
  const android = d.ready.android;
  const rows = [
    { name: 'Node.js', ok: supportedNode(d.node), detail: `${d.node} (requires ${engine})`,
      fix: 'Install Node.js 22.13.0+ on the 22.x line or Node.js 24+', blocking: true },
    { name: 'Xcode', ok: Boolean(d.toolchain.xcode), detail: d.toolchain.xcode ?? 'xcodebuild -version failed',
      fix: 'Install Xcode and select it with xcode-select', blocking: false },
    { name: 'CocoaPods', ok: Boolean(d.pods), detail: d.pods ?? 'pod --version failed',
      fix: 'Install CocoaPods and add pod to PATH', blocking: false },
    { name: 'JDK 17+', ok: Number(d.toolchain.java) >= 17, detail: d.toolchain.java ?? 'java -version failed',
      fix: 'Install JDK 17 or a newer compatible JDK, then set JAVA_HOME', blocking: false },
    { name: 'Android SDK', ok: Boolean(d.toolchain.androidSdk), detail: d.sdkPath,
      fix: 'Install the Android SDK and set ANDROID_HOME to its directory', blocking: false },
    { name: 'daemon', ok: d.reachable, detail: d.coordinator,
      fix: 'Start exs daemon or run exs install-agent. For a remote daemon, check the coordinator URL and token', blocking: true },
    { name: 'config permissions', ok: d.configMode === 0o600 && !d.configProblem, detail: d.configProblem ??
      (d.configMode === null ? 'config.json is missing or unreadable' : d.configMode.toString(8)),
      fix: d.configProblem ? 'Repair config.json' : `Set mode 600 on ${join(d.dataHome, 'config.json')} when it exists`,
      blocking: Boolean(d.configProblem) },
    { name: 'free disk', ok: d.disk !== null && d.disk >= d.minDisk,
      detail: `${d.disk === null ? 'unavailable' : `${d.disk.toFixed(1)} GB free`} (${d.minDisk} GB worker minimum)`,
      fix: 'Free disk space on the build worker or use a worker with more disk space', blocking: false },
    { name: 'data directory', ok: true, detail: `${d.dataHome} (${d.dataSource})`, fix: '', blocking: false },
    { name: 'simlock', ok: d.simlock, detail: d.simlock ? 'available' : 'optional',
      fix: 'Install simlock when agents share simulators or emulators', blocking: false },
    ...d.agents.map((agent) => ({
      name: `${agent.name === 'claude' ? 'Claude Code' : 'Codex'} setup`, ok: agent.configured,
      detail: agent.configured ? 'configured' : agent.installed ? 'incomplete' : 'agent not installed',
      fix: agent.installed ? 'Run exs setup to connect this agent' : 'Install this agent if you want to use the integration',
      blocking: false,
    })),
  ];
  for (const [target, ok] of [['ios', ios], ['android', android]] as const) {
    if (platform && platform !== target) continue;
    rows.push({ name: `${target === 'ios' ? 'iOS' : 'Android'} build worker`, ok,
      detail: ok ? 'matching worker available' : 'no eligible worker reported',
      fix: 'Start a worker with a matching toolchain and enough free disk',
      blocking: Boolean(platform) || (!ios && !android) });
  }
  return rows;
}

async function probe(command: string, args: string[]) {
  try {
    const out = await run(command, args, { timeout: 5000 });
    return [out.stdout.trim(), out.stderr.trim()].filter(Boolean).join('\n');
  } catch { return null; }
}

export async function doctor(platform?: Platform) {
  const home = configHome();
  const dataSource = process.env.EXS_HOME !== undefined ? 'EXS_HOME'
    : home === join(homedir(), '.expo-server') ? 'legacy directory' : 'default';
  let cfg;
  let configProblem;
  try { cfg = loadConfig(process.env, false); } catch (error) {
    configProblem = error instanceof SyntaxError ? 'invalid JSON' : 'config.json could not be read';
  }
  const coordinator = cfg?.coordinator ?? process.env.EXS_COORDINATOR ?? 'http://127.0.0.1:7787';
  const configPath = join(home, 'config.json');
  let diskPath = resolve(home);
  while (!existsSync(diskPath) && dirname(diskPath) !== diskPath) diskPath = dirname(diskPath);
  const api = cfg ? new Api(coordinator, cfg.token) : null;
  const [xcode, pods, java, simlock, configMode, disk, status] = await Promise.all([
    probe('xcodebuild', ['-version']),
    probe('pod', ['--version']),
    probe(javaCommand(), ['-version']),
    probe('simlock', ['--version']),
    stat(configPath).then((info) => info.mode & 0o7777, () => null),
    freeDiskGB(diskPath).catch(() => null),
    api?.json<{ workers: { host: string; online: boolean; caps: WorkerCaps }[] }>(
      'GET', '/v1/status', undefined, AbortSignal.timeout(3000)).catch(() => null),
  ]);
  const sdkPath = androidSdkPath();
  const toolchain = {
    xcode: xcode?.match(/Xcode\s+([\d.]+)/)?.[1], java: java?.match(/version "(\d+)/)?.[1],
    androidSdk: existsSync(sdkPath),
  };
  const minDisk = cfg?.minFreeDiskGB ?? 10;
  const ready = (target: Platform) => {
    const local = toolchainFor(target, toolchain);
    return status?.workers.some((worker) =>
      worker.online && worker.caps.platforms.includes(target) && worker.caps.freeDiskGB >= minDisk &&
      (!local || toolchainFor(target, worker.caps.toolchain) === local) &&
      (worker.host !== localHostName() ||
        (target === 'ios' ? Boolean(local && pods) : Boolean(local && Number(toolchain.java) >= 17)))) ?? false;
  };
  return doctorChecks({
    node: process.versions.node, toolchain, sdkPath, pods, coordinator, reachable: Boolean(status), configMode, configProblem,
    disk, minDisk, dataHome: home, dataSource, simlock: simlock !== null, agents: agentStatus(),
    ready: { ios: ready('ios'), android: ready('android') },
  }, platform);
}
