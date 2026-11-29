import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickWorker, type SchedWorker, type SchedJob } from '../src/scheduler.ts';

const job: SchedJob = { project: 'venn-1', platform: 'ios', toolchain: 'xcode-27.1', sourceKind: 'upload', clientHost: 'mac1' };
function w(id: string, over: Partial<SchedWorker['caps']> = {}, running = 0, host = id): SchedWorker {
  return { id, host, running, caps: { platforms: ['ios', 'android'], toolchain: { xcode: '27.1', java: '21', androidSdk: true }, slots: 1, cpus: 10, freeDiskGB: 100, warm: [], ...over } };
}

test('never dispatches to a mismatched toolchain', () => {
  assert.equal(pickWorker(job, [w('old', { toolchain: { xcode: '26.4' } })], 10), null);
});

test('skips workers without the platform, without disk, or full', () => {
  assert.equal(pickWorker(job, [w('a', { platforms: ['android'] }), w('b', { freeDiskGB: 3 }), w('c', {}, 1)], 10), null);
});

test('prefers a warm workspace over more cpus', () => {
  assert.equal(pickWorker(job, [w('big', { cpus: 24 }), w('warm', { cpus: 8, warm: ['venn-1/ios'] })], 10), 'warm');
});

test('prefers more cpus when nothing is warm', () => {
  assert.equal(pickWorker(job, [w('small', { cpus: 8 }), w('big', { cpus: 24 })], 10), 'big');
});

test('path-sourced jobs only go to the client host', () => {
  const pj = { ...job, sourceKind: 'path' as const };
  assert.equal(pickWorker(pj, [w('remote', { cpus: 64 }), w('local', { cpus: 8 }, 0, 'mac1')], 10), 'local');
});
