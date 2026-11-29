import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { javaCommand, toolchainFor } from '../src/toolchain.ts';
import { installAgent, plist, stableNode } from '../src/launchd.ts';
import { buildEnv } from '../src/runners/common.ts';

test('javaCommand prefers $JAVA_HOME/bin/java (the JDK the user pinned) over PATH', () => {
  const home = mkdtempSync(join(tmpdir(), 'exs-jdk-'));
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'java'), '#!/bin/sh\n');
  chmodSync(join(home, 'bin', 'java'), 0o755);
  assert.equal(javaCommand({ JAVA_HOME: home }), join(home, 'bin', 'java'));
  assert.equal(javaCommand({}), 'java');
  assert.equal(javaCommand({ JAVA_HOME: '/nope' }), 'java');
});

test('build env puts $JAVA_HOME/bin first on PATH so gradle uses the same JDK as the key', () => {
  const env = buildEnv({}, { JAVA_HOME: '/jdk17', PATH: '/usr/bin' });
  assert.ok(env.PATH.startsWith('/jdk17/bin:'), env.PATH);
  assert.equal(env.JAVA_HOME, '/jdk17');
});

test('LaunchAgent carries JAVA_HOME and ANDROID_HOME from the installing shell', () => {
  const p = plist({ node: '/n', cli: '/c', role: 'daemon', home: '/h', env: { JAVA_HOME: '/jdk17', ANDROID_HOME: '/sdk' } });
  assert.match(p, /<key>JAVA_HOME<\/key><string>\/jdk17<\/string>/);
  assert.match(p, /<key>ANDROID_HOME<\/key><string>\/sdk<\/string>/);
  assert.match(p, /<key>PATH<\/key><string>\/jdk17\/bin:/);
});

test('toolchainFor needs both a JDK and the Android SDK for android', () => {
  assert.equal(toolchainFor('android', { java: '17', androidSdk: false }), null);
  assert.equal(toolchainFor('android', { java: '17', androidSdk: true }), 'java-17');
  assert.equal(toolchainFor('ios', { xcode: '27.1' }), 'xcode-27.1');
});

test('installAgent boots out and removes the legacy plist before loading the new worker', async (t) => {
  const userHome = mkdtempSync(join(tmpdir(), 'exs-launchd-'));
  t.after(() => rmSync(userHome, { recursive: true, force: true }));
  const agents = join(userHome, 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  const legacy = join(agents, 'com.expo-server.exs.plist');
  const other = join(agents, 'com.example.service.plist');
  writeFileSync(legacy, 'old');
  writeFileSync(other, 'keep');
  const calls: string[][] = [];
  const { path, replaced } = await installAgent({ node: '/n', cli: '/c', role: 'worker', home: join(userHome, '.exs') }, {
    userHome, uid: 501, sleep: async () => {},
    launchctl: async (args) => {
      calls.push(args);
      if (args[0] === 'bootstrap') assert.equal(existsSync(legacy), false);
    },
  });
  assert.equal(path, join(agents, 'dev.exs.worker.plist'));
  assert.deepEqual(replaced, ['com.expo-server.exs']);
  assert.deepEqual(calls, [
    ['bootout', 'gui/501', legacy],
    ['enable', 'gui/501/dev.exs.worker'],
    ['bootstrap', 'gui/501', path],
  ]);
  assert.match(readFileSync(path, 'utf8'), /<string>dev\.exs\.worker<\/string>/);
  assert.equal(readFileSync(other, 'utf8'), 'keep');
});

test('installAgent retries a transient bootstrap error and restores the old service when the new one never starts', async (t) => {
  const userHome = mkdtempSync(join(tmpdir(), 'exs-launchd-'));
  t.after(() => rmSync(userHome, { recursive: true, force: true }));
  const agents = join(userHome, 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  const legacy = join(agents, 'com.expo-server.exs.plist');
  writeFileSync(legacy, 'old');
  const opts = { node: '/n', cli: '/c', role: 'daemon' as const, home: join(userHome, '.exs') };

  let fails = 2;
  const ok = await installAgent(opts, { userHome, uid: 501, sleep: async () => {}, launchctl: async (args) => {
    if (args[0] === 'bootstrap' && fails-- > 0) throw new Error('5: Input/output error');
  } });
  assert.equal(ok.path, join(agents, 'dev.exs.daemon.plist'));

  rmSync(ok.path);
  writeFileSync(legacy, 'old');
  const calls: string[][] = [];
  await assert.rejects(installAgent(opts, { userHome, uid: 501, sleep: async () => {}, launchctl: async (args) => {
    calls.push(args);
    if (args[0] === 'bootstrap' && args[2] !== legacy) throw new Error('5: Input/output error');
  } }), /previous service was restored/);
  assert.equal(readFileSync(legacy, 'utf8'), 'old');
  assert.equal(existsSync(join(agents, 'dev.exs.daemon.plist')), false);
  assert.deepEqual(calls.at(-1), ['bootstrap', 'gui/501', legacy]);
});

test('stableNode keeps an unversioned PATH entry instead of the Cellar path', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exs-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cellar = join(dir, 'Cellar', 'node', '26.5.0', 'bin');
  mkdirSync(cellar, { recursive: true });
  writeFileSync(join(cellar, 'node'), '');
  mkdirSync(join(dir, 'bin'));
  symlinkSync(join(cellar, 'node'), join(dir, 'bin', 'node'));
  assert.equal(stableNode(join(cellar, 'node'), join(dir, 'bin')), join(dir, 'bin', 'node'));
  assert.equal(stableNode(join(cellar, 'node'), '/nowhere'), join(cellar, 'node'));
});
