import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doctorChecks, supportedNode } from '../src/doctor.ts';

const local = {
  node: '22.13.0', toolchain: { xcode: '26.1', java: '17', androidSdk: true }, sdkPath: '/sdk', pods: '1.16.2',
  coordinator: 'http://127.0.0.1:7787', reachable: true, configMode: 0o600,
  disk: 45, minDisk: 10, dataHome: '/example/.exs', dataSource: 'default',
  simlock: false, agents: [], ready: { ios: true, android: true },
};

test('doctor enforces the minimum supported Node release', () => {
  assert.equal(supportedNode('22.12.9'), false);
  assert.equal(supportedNode('22.13.0'), true);
  assert.equal(supportedNode('23.0.0'), false);
  assert.equal(supportedNode('24.0.0'), true);
});

test('doctor reports optional failures without failing an available build target', () => {
  const rows = doctorChecks({ ...local, configMode: 0o644,
    toolchain: { ...local.toolchain, java: '11' }, ready: { ios: true, android: false } });
  assert.equal(rows.some((row) => !row.ok && row.blocking), false);
  assert.equal(rows.find((row) => row.name === 'simlock')?.ok, false);
  assert.equal(rows.find((row) => row.name === 'config permissions')?.ok, false);
  assert.equal(rows.find((row) => row.name === 'JDK 17+')?.ok, false);
});

test('doctor marks an unavailable requested target and unreachable daemon as blocking', () => {
  const rows = doctorChecks({ ...local, reachable: false, ready: { ios: false, android: true } }, 'ios');
  const blockers = rows.filter((row) => !row.ok && row.blocking).map((row) => row.name);
  assert.deepEqual(blockers, ['daemon', 'iOS build worker']);
});

test('doctor treats limited local disk as advisory when a matching worker is available', () => {
  const rows = doctorChecks({ ...local, disk: 2, toolchain: {}, ready: { ios: false, android: true } }, 'android');
  assert.equal(rows.find((row) => row.name === 'free disk')?.ok, false);
  assert.equal(rows.some((row) => !row.ok && row.blocking), false);
});
