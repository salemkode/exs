import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { stabilizeMtimes } from '../mtimes.ts';
import { cloneCopy, fileOr, prebuild, readState, runCmd, sha, writeState, type Runner, type RunnerCtx } from './common.ts';

async function pods(ctx: RunnerCtx, force: boolean): Promise<void> {
  const ios = join(ctx.app, 'ios');
  const h = sha(fileOr(join(ios, 'Podfile')), fileOr(join(ios, 'Podfile.properties.json')), ctx.deps);
  const st = await readState(ctx.ws);
  if (!force && st.podsHash === h && existsSync(join(ios, 'Pods', 'Manifest.lock'))) { ctx.log('pods unchanged, skipping pod install\n'); return; }
  ctx.log(`exs: pod inputs ${h.slice(0, 12)} (last ${st.podsHash?.slice(0, 12) ?? 'none'}), running pod install\n`);
  const bundler = existsSync(join(ctx.app, 'Gemfile')) && existsSync(join(ctx.app, 'Gemfile.lock'));
  const opts = { cwd: ios, log: ctx.log, signal: ctx.signal, pidDir: ctx.pidDir, env: ctx.env };
  if (bundler) await runCmd('bundle', ['exec', 'pod', 'install'], opts);
  else await runCmd('pod', ['install'], opts);
  await writeState(ctx.ws, { podsHash: h });
}

export const SIM_SIGNING = ['CODE_SIGN_IDENTITY=-', 'CODE_SIGN_STYLE=Manual', 'DEVELOPMENT_TEAM=', 'PROVISIONING_PROFILE_SPECIFIER=', 'PROVISIONING_PROFILE='];

async function xcodebuild(ctx: RunnerCtx): Promise<string> {
  const ios = join(ctx.app, 'ios');
  const wsName = (await readdir(ios)).find((f) => f.endsWith('.xcworkspace'));
  if (!wsName) throw new Error('no .xcworkspace in ios/ (did pod install run?)');
  const scheme = basename(wsName, '.xcworkspace');
  const config = ctx.job.variant === 'release' ? 'Release' : 'Debug';
  const derived = join(ctx.ws, 'derived');
  await runCmd('xcodebuild', [
    '-workspace', join(ios, wsName), '-scheme', scheme, '-configuration', config,
    '-sdk', 'iphonesimulator', '-destination', 'generic/platform=iOS Simulator',
    '-derivedDataPath', derived, '-quiet',
    'ARCHS=arm64', 'ONLY_ACTIVE_ARCH=NO', 'COMPILER_INDEX_STORE_ENABLE=NO',
    // Ad-hoc ("Sign to Run Locally") like `expo run:ios` does for a simulator: no team or profile needed,
    // and the entitlements (keychain groups, app groups) are embedded, so Keychain/SecureStore work.
    ...SIM_SIGNING,
    'build',
  ], { cwd: ios, log: ctx.log, signal: ctx.signal, pidDir: ctx.pidDir, env: ctx.env });
  const products = join(derived, 'Build', 'Products', `${config}-iphonesimulator`);
  const apps = (await readdir(products)).filter((f) => f.endsWith('.app'));
  const app = apps.find((a) => a === `${scheme}.app`) ?? apps[0];
  if (!app) throw new Error(`xcodebuild produced no .app in ${products}`);
  return join(products, app);
}

/** iOS Simulator .app: clean expo prebuild (CNG, Pods kept) → pod install (when needed) → xcodebuild into a shared DerivedData. */
export const iosRunner: Runner = async (ctx) => {
  if (ctx.cng) await prebuild(ctx, 'ios');
  // A clean prebuild regenerates the Xcode project without CocoaPods integration, so CNG always needs pod install
  // (fast: Pods/ and Podfile.lock were kept). Bare projects skip it when the Podfile and deps are unchanged.
  await pods(ctx, ctx.cng);
  const st = await stabilizeMtimes(join(ctx.app, 'ios'), join(ctx.ws, 'ios-mtimes.json'));
  ctx.log(`exs: kept the previous mtime of ${st.restored} regenerated but unchanged files (of ${st.files}) in ios/\n`);
  let app: string;
  try {
    app = await xcodebuild(ctx);
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.log(`\nbuild failed; retrying once with a fresh pod install\n`);
    await pods(ctx, true);
    app = await xcodebuild(ctx);
  }
  const dest = join(ctx.out, basename(app));
  await cloneCopy(app, dest, { cwd: ctx.out, log: ctx.log, signal: ctx.signal });
  return { artifactPath: dest };
};
