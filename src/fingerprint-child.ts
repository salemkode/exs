// Prints the @expo/fingerprint hash of argv[2] for platform argv[3]. Run by computeFingerprint in a fresh process.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, platform] = process.argv.slice(2);
type Mod = { createFingerprintAsync: (root: string, opts: object) => Promise<{ hash: string }> };
// The copy Expo itself uses for this project: the app's own, else the one next to its `expo` package
// (isolated installs such as bun's hide it from the app), else ours.
async function load(): Promise<Mod> {
  const fromApp = createRequire(join(root, 'package.json'));
  for (const resolve of [
    () => fromApp.resolve('@expo/fingerprint'),
    () => createRequire(fromApp.resolve('expo/package.json')).resolve('@expo/fingerprint'),
    () => createRequire(createRequire(fromApp.resolve('expo/package.json')).resolve('@expo/cli/package.json')).resolve('@expo/fingerprint'),
  ]) {
    try { return await import(pathToFileURL(resolve()).href); } catch {}
  }
  return import('@expo/fingerprint');
}
const mod = await load();
const fp = await mod.createFingerprintAsync(root, { platforms: [platform], silent: true });
process.stdout.write(`${fp.hash}\n`);
