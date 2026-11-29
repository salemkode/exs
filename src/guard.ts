// PreToolUse hook for Claude Code and Codex: stop agents from building Expo native apps outside exs.
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { findAppRoot } from './fingerprint.ts';

/** Commands that always mean "build this Expo app natively, here". */
const EXPO_ONLY: [RegExp, string][] = [
  [/\bexpo\s+run:(ios|android)\b/, 'expo run:$1'],
  [/\bexpo\s+prebuild\b/, 'expo prebuild'],
  // bun/npm/yarn/pnpm [run] [--flag [value]]... ios|android[:variant]
  [/\b(?:bun|npm|yarn|pnpm)(?:\s+run)?(?:\s+--?[\w-]+(?:[= ](?!ios\b|android\b)[^\s;&|]+)?)*\s+((?:ios|android)(?::[\w-]+)?)(?=$|[\s;&|)])/, 'the $1 script'],
];
/** Native build tools: blocked only inside an Expo app (they are fine for other projects). */
const NATIVE: [RegExp, string][] = [
  [/\bpod\s+install\b/, 'pod install'],
  [/\bxcodebuild\b(?=[^;&|]*\s(?:build|archive|-workspace|-project)\b)/, 'xcodebuild'],
  [/(?:^|[\s/])gradlew\s+[^;&|]*\b(?:assemble|install|bundle)\w*/, 'gradlew'],
];

function dirOf(command: string, cwd: string): string {
  // `cd <dir> && ...` (the common agent idiom) moves the effective directory.
  const m = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/);
  if (!m) return cwd;
  let d = m[1].replace(/^["']|["']$/g, '');
  if (d.startsWith('~')) d = join(process.env.HOME ?? '', d.slice(1));
  return isAbsolute(d) ? d : resolve(cwd, d);
}

function inExpoApp(dir: string): boolean {
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir); // `cd ios && pod install` before ios/ exists

  try { findAppRoot(dir); return true; } catch (e) { return /several Expo apps/.test((e as Error).message); }
}

/** Why this command should go through exs instead, or null to allow it. */
export function guard(command: string, cwd: string): string | null {
  if (!command || /\bEXS_DIRECT=1\b/.test(command) || /^\s*exs\s/.test(command)) return null;
  let what: string | null = null;
  for (const [re, label] of EXPO_ONLY) {
    const m = command.match(re);
    if (m) { what = label.replace('$1', m[1] ?? ''); break; }
  }
  if (!what) {
    for (const [re, label] of NATIVE) if (re.test(command)) { what = label; break; }
  }
  if (!what) return null;
  const dir = dirOf(command, cwd);
  if (!inExpoApp(dir)) return null;
  return `exs: ${what} builds this Expo app's native binary in the worktree and leaves build output there. ` +
    'Use the shared build server instead, which reuses any build with the same fingerprint:\n' +
    '  exs build ios            # or android; add APP_VARIANT=dev for ios:dev, --release for a JS-embedded build\n' +
    '  exs install ios          # build or reuse, then install and launch on your device\n' +
    'Then start Metro on your port (e.g. APP_VARIANT=dev bunx expo start --dev-client --port <port>). ' +
    'Run `exs instructions` for the rules. Only if the task needs a build exs cannot make (signed device or App Store build), ' +
    'prefix the command with EXS_DIRECT=1 and say why.';
}

/** Read a hook payload on stdin and answer in the shared Claude Code / Codex PreToolUse format. */
export async function runHook(): Promise<void> {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let p: { tool_input?: { command?: unknown; cmd?: unknown }; cwd?: string };
  try { p = JSON.parse(raw); } catch { return; }
  const cmd = p.tool_input?.command ?? p.tool_input?.cmd;
  const command = Array.isArray(cmd) ? cmd.join(' ') : String(cmd ?? '');
  const reason = guard(command, p.cwd ?? process.cwd());
  if (reason) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  }
}
