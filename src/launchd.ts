import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);
export const LABEL = 'dev.exs.daemon';
const WORKER_LABEL = 'dev.exs.worker';
const LEGACY_LABELS = ['com.expo-server.exs', 'com.expo-server.daemon', 'com.expo-server.worker'];

function plistPath(label: string, userHome: string) {
  return join(userHome, 'Library', 'LaunchAgents', `${label}.plist`);
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface AgentOptions { node: string; cli: string; role: 'daemon' | 'worker'; home: string; env?: Record<string, string | undefined> }

/** Env worth carrying from the installing shell into the agent: the pinned JDK and Android SDK. */
export function agentEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT']) if (env[k]) out[k] = env[k]!;
  return out;
}

export function plist(o: AgentOptions): string {
  const extra = o.env ?? {};
  const path = [...(extra.JAVA_HOME ? [join(extra.JAVA_HOME, 'bin')] : []), '/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.bun/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  const flags = o.cli.endsWith('.ts') ? ['--experimental-strip-types'] : [];
  const args = [o.node, '--disable-warning=ExperimentalWarning', ...flags, o.cli, o.role].map((a) => `    <string>${esc(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${o.role === 'worker' ? WORKER_LABEL : LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(path)}</string>
    <key>EXS_HOME</key><string>${esc(o.home)}</string>
    <key>LANG</key><string>en_US.UTF-8</string>
${Object.entries(extra).filter(([, v]) => v).map(([k, v]) => `    <key>${esc(k)}</key><string>${esc(v!)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${esc(join(o.home, 'logs', `${o.role}.log`))}</string>
  <key>StandardErrorPath</key><string>${esc(join(o.home, 'logs', `${o.role}.log`))}</string>
</dict>
</plist>
`;
}

const runLaunchctl = async (args: string[]) => { await run('launchctl', args); };

async function bootoutAgent(label: string, path: string, domain: string, launchctl: typeof runLaunchctl) {
  try {
    await launchctl(['bootout', domain, path]);
  } catch (error) {
    // An unloaded plist can make bootout return a generic I/O error. Confirm the service is absent.
    const unloaded = await launchctl(['print', `${domain}/${label}`]).then(() => false, (e) =>
      /could not find service|no such process/i.test(String(e)));
    if (!unloaded) throw error;
  }
}

async function removeAgent(label: string, userHome: string, domain: string, launchctl: typeof runLaunchctl) {
  const path = plistPath(label, userHome);
  if (!existsSync(path)) return false;
  await bootoutAgent(label, path, domain, launchctl);
  await rm(path);
  return true;
}

/** Right after a bootout, launchd often answers bootstrap with "5: Input/output error" for a moment. */
async function bootstrapWithRetry(domain: string, path: string, launchctl: typeof runLaunchctl, sleep: (ms: number) => Promise<void>) {
  for (let attempt = 1; ; attempt++) {
    try { return await launchctl(['bootstrap', domain, path]); } catch (error) {
      if (attempt >= 5) throw error;
      await sleep(500 * attempt);
    }
  }
}

/**
 * The daemon and the worker are one role per Mac: installing either replaces the other and any legacy label.
 * The old services are only stopped until the new one is running; if it fails to start they are put back.
 */
export async function installAgent(o: AgentOptions, { userHome = homedir(), uid = userInfo().uid, launchctl = runLaunchctl,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = {}) {
  const label = o.role === 'worker' ? WORKER_LABEL : LABEL;
  const p = plistPath(label, userHome);
  const domain = `gui/${uid}`;
  const previous: { label: string; path: string; body: string }[] = [];
  for (const old of [...LEGACY_LABELS, LABEL, WORKER_LABEL]) {
    const path = plistPath(old, userHome);
    if (!existsSync(path)) continue;
    previous.push({ label: old, path, body: await readFile(path, 'utf8') });
    await bootoutAgent(old, path, domain, launchctl);
  }
  await mkdir(join(userHome, 'Library', 'LaunchAgents'), { recursive: true });
  await mkdir(join(o.home, 'logs'), { recursive: true });
  for (const old of previous) if (old.path !== p) await rm(old.path);
  await writeFile(p, plist(o));
  try {
    await launchctl(['enable', `${domain}/${label}`]);
    await bootstrapWithRetry(domain, p, launchctl, sleep);
  } catch (error) {
    await rm(p, { force: true });
    for (const old of previous) {
      await writeFile(old.path, old.body);
      await bootstrapWithRetry(domain, old.path, launchctl, sleep).catch(() => {});
    }
    throw new Error(`launchd did not start ${label}: ${(error as Error).message}` +
      (previous.length ? '; the previous service was restored' : ''));
  }
  return { path: p, replaced: previous.filter((old) => old.path !== p).map((old) => old.label) };
}

/** A Node path that survives `brew upgrade node` (process.execPath points into a versioned Cellar dir). */
export function stableNode(execPath = process.execPath, pathEnv = process.env.PATH ?? ''): string {
  let real: string;
  try { real = realpathSync(execPath); } catch { return execPath; }
  for (const dir of [...pathEnv.split(':'), '/opt/homebrew/bin', '/usr/local/bin']) {
    if (!dir) continue;
    const candidate = join(dir, 'node');
    try { if (candidate !== real && realpathSync(candidate) === real) return candidate; } catch { /* not there */ }
  }
  return execPath;
}

export async function uninstallAgent({ userHome = homedir(), uid = userInfo().uid, launchctl = runLaunchctl } = {}) {
  const removed = [];
  for (const label of [...LEGACY_LABELS, LABEL, WORKER_LABEL]) {
    if (await removeAgent(label, userHome, `gui/${uid}`, launchctl)) removed.push(plistPath(label, userHome));
  }
  return removed;
}
