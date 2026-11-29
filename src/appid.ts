import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { androidSdkPath } from './toolchain.ts';

const run = promisify(execFile);

/** The bundle id (.app) or package name (.apk) of an artifact, or null if it cannot be read. */
export async function appIdOf(artifactPath: string): Promise<string | null> {
  try {
    if (artifactPath.endsWith('.app')) {
      const r = await run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(artifactPath, 'Info.plist')]);
      return r.stdout.trim() || null;
    }
    if (artifactPath.endsWith('.apk')) {
      const sdk = androidSdkPath();
      const bt = join(sdk, 'build-tools');
      const versions = existsSync(bt) ? readdirSync(bt).sort().reverse() : [];
      for (const v of versions) {
        const aapt2 = join(bt, v, 'aapt2');
        if (!existsSync(aapt2)) continue;
        const r = await run(aapt2, ['dump', 'packagename', artifactPath]);
        return r.stdout.trim() || null;
      }
    }
  } catch {}
  return null;
}

/** The expo-dev-client URL scheme (exp+<slug>) the artifact registers, or null when it has no dev client. */
export async function devClientScheme(artifactPath: string): Promise<string | null> {
  try {
    if (artifactPath.endsWith('.app')) {
      const r = await run('plutil', ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', join(artifactPath, 'Info.plist')]);
      const types = JSON.parse(r.stdout) as { CFBundleURLSchemes?: string[] }[];
      return types.flatMap((t) => t.CFBundleURLSchemes ?? []).find((s) => s.startsWith('exp+')) ?? null;
    }
    if (artifactPath.endsWith('.apk')) {
      const sdk = androidSdkPath();
      const bt = join(sdk, 'build-tools');
      for (const v of existsSync(bt) ? readdirSync(bt).sort().reverse() : []) {
        const aapt2 = join(bt, v, 'aapt2');
        if (!existsSync(aapt2)) continue;
        const r = await run(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', artifactPath], { maxBuffer: 64 * 1024 * 1024 });
        return r.stdout.match(/"(exp\+[^"]+)"/)?.[1] ?? null;
      }
    }
  } catch {}
  return null;
}

/** The deep link that points a dev-client build at a Metro server. */
export function devClientUrl(scheme: string, host: string, port: number): string {
  return `${scheme}://expo-development-client/?url=${encodeURIComponent(`http://${host}:${port}`)}`;
}
