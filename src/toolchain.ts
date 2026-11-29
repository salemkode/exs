import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Platform, Toolchain } from './types.ts';

const run = promisify(execFile);

async function out(cmd: string, args: string[]): Promise<string | null> {
  try {
    const r = await run(cmd, args, { timeout: 15000 });
    return `${r.stdout}\n${r.stderr}`;
  } catch {
    return null;
  }
}

/** The java the build will use: $JAVA_HOME/bin/java when set (users pin RN's JDK that way), else PATH. */
export function javaCommand(env: Record<string, string | undefined> = process.env): string {
  const j = env.JAVA_HOME && join(env.JAVA_HOME, 'bin', 'java');
  return j && existsSync(j) ? j : 'java';
}

export function androidSdkPath(env = process.env) {
  return env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? join(homedir(), 'Library/Android/sdk');
}

export async function detectToolchain(): Promise<Toolchain> {
  const tc: Toolchain = {};
  const x = await out('xcodebuild', ['-version']);
  const xm = x?.match(/Xcode\s+([\d.]+)/);
  if (xm) tc.xcode = xm[1];
  const j = await out(javaCommand(), ['-version']);
  const jm = j?.match(/version "(\d+)/);
  if (jm) tc.java = jm[1];
  tc.androidSdk = existsSync(androidSdkPath());
  return tc;
}

/** The toolchain component of a build key, or null when this machine cannot build the platform. */
export function toolchainFor(platform: Platform, tc: Toolchain): string | null {
  if (platform === 'ios') return tc.xcode ? `xcode-${tc.xcode}` : null;
  return tc.java && tc.androidSdk ? `java-${tc.java}` : null;
}

export function platformsFor(tc: Toolchain): Platform[] {
  return (['ios', 'android'] as const).filter((p) => toolchainFor(p, tc) !== null);
}
