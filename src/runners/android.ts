import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cloneCopy, prebuild, runCmd, type Runner, type RunnerCtx } from './common.ts';

async function gradle(ctx: RunnerCtx): Promise<string> {
  const android = join(ctx.app, 'android');
  const v = ctx.job.variant;
  const task = v === 'release' ? 'assembleRelease' : 'assembleDebug';
  await runCmd('./gradlew', [task, '-PreactNativeArchitectures=arm64-v8a', '--build-cache', '--console=plain'], {
    cwd: android, log: ctx.log, signal: ctx.signal, pidDir: ctx.pidDir, env: ctx.env,
  });
  const dir = join(android, 'app', 'build', 'outputs', 'apk', v);
  const apks = existsSync(dir) ? (await readdir(dir)).filter((f) => f.endsWith('.apk')) : [];
  const apk = apks.find((a) => a === `app-${v}.apk`) ?? apks.find((a) => a.includes('universal')) ?? apks[0];
  if (!apk) throw new Error(`gradle produced no .apk in ${dir}`);
  return join(dir, apk);
}

/** Android .apk: expo prebuild (CNG) → gradlew assemble<Variant> with the Gradle build cache. */
export const androidRunner: Runner = async (ctx) => {
  if (ctx.cng) await prebuild(ctx, 'android');
  const apk = await gradle(ctx);
  const dest = join(ctx.out, `${ctx.job.projectName}-${ctx.job.variant}.apk`);
  await cloneCopy(apk, dest, { cwd: ctx.out, log: ctx.log, signal: ctx.signal });
  return { artifactPath: dest };
};
