import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stabilizeMtimes } from '../src/mtimes.ts';

test('regenerated files with unchanged bytes get their previous mtime back; changed ones keep the new one', async () => {
  const d = mkdtempSync(join(tmpdir(), 'exs-mt-'));
  const ios = join(d, 'ios');
  mkdirSync(join(ios, 'build', 'generated'), { recursive: true });
  const m = join(d, 'm.json');
  writeFileSync(join(ios, 'build', 'generated', 'Codegen.h'), 'same');
  writeFileSync(join(ios, 'Info.plist'), 'v1');
  utimesSync(join(ios, 'build', 'generated', 'Codegen.h'), 1000, 1000);
  utimesSync(join(ios, 'Info.plist'), 1000, 1000);
  await stabilizeMtimes(ios, m);
  // a clean prebuild regenerates everything
  rmSync(ios, { recursive: true });
  mkdirSync(join(ios, 'build', 'generated'), { recursive: true });
  writeFileSync(join(ios, 'build', 'generated', 'Codegen.h'), 'same');
  writeFileSync(join(ios, 'Info.plist'), 'v2');
  const r = await stabilizeMtimes(ios, m);
  assert.equal(r.restored, 1);
  assert.equal(Math.round(statSync(join(ios, 'build', 'generated', 'Codegen.h')).mtimeMs), 1000_000);
  assert.ok(statSync(join(ios, 'Info.plist')).mtimeMs > 1000_000);
});
