import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installArtifact } from '../src/simlock.ts';

const ios = 'FE000000-0000-0000-0000-000000000001';
const other = 'FE000000-0000-0000-0000-000000000002';
const leases = [{ id: 'lease', deviceId: 'sim', requesterId: 'caller', ownerId: 'caller' }];
const devices = [{ id: 'sim', address: ios, spec: { platform: 'ios', model: 'iPhone' } }];
const opts = { say: () => {}, launch: true, scheme: async () => 'exp+myapp' };

function runner(replies: Record<string, string> = {}) {
  const calls: string[] = [];
  return {
    calls,
    command: async (program: string, args: string[]) => {
      const key = [program, ...args].join(' ');
      calls.push(key);
      if (key in replies) return replies[key];
      if (key === 'simlock whoami') throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      return '';
    },
  };
}

test('iOS uses the owned simlock lease and starts the dev client on Metro', async () => {
  const r = runner({
    'simlock whoami': 'Principal: caller',
    'simlock list --leases': JSON.stringify(leases),
    'simlock list --devices': JSON.stringify(devices),
  });
  assert.equal(await installArtifact('ios', '/app.app', 'dev.example.app', { ...opts, port: 8097 }, r.command), ios);
  assert.deepEqual(r.calls.slice(3), [
    `simlock simctl install ${ios} /app.app`,
    `simlock simctl launch --terminate-running-process ${ios} dev.example.app --initialUrl http://localhost:8097`,
  ]);
});

test('iOS uses the single booted simulator directly without simlock', async () => {
  const r = runner({ 'xcrun simctl list devices booted --json': JSON.stringify({ devices: { iOS: [{ udid: ios }] } }) });
  assert.equal(await installArtifact('ios', '/app.app', null, opts, r.command), ios);
  assert.equal(r.calls.at(-1), `xcrun simctl install ${ios} /app.app`);
});

test('iOS gives a fix hint when no simulator is booted', async () => {
  const r = runner({ 'xcrun simctl list devices booted --json': '{"devices":{}}' });
  await assert.rejects(installArtifact('ios', '/app.app', null, opts, r.command), /no booted iOS simulator/i);
  assert.equal(r.calls.length, 2);
});

test('with simlock installed, a foreign lease blocks its device and no lease means no automatic pick', async () => {
  const r = runner({
    'simlock whoami': 'Principal: caller',
    'simlock list --leases': JSON.stringify([{ ...leases[0], requesterId: 'foreign', ownerId: 'foreign' }]),
    'simlock list --devices': JSON.stringify(devices),
    'xcrun simctl list devices booted --json': JSON.stringify({ devices: { iOS: [{ udid: ios }, { udid: other }] } }),
  });
  await assert.rejects(installArtifact('ios', '/app.app', null, { ...opts, device: ios.toLowerCase() }, r.command), /leased by another/i);
  await assert.rejects(installArtifact('ios', '/app.app', null, opts, r.command), /no simlock ios lease/i);
  // A device simlock does not manage can still be named explicitly.
  assert.equal(await installArtifact('ios', '/app.app', null, { ...opts, device: other }, r.command), other);
  assert.equal(r.calls.at(-1), `xcrun simctl install ${other} /app.app`);
});

test('with simlock installed and no leases at all, an idle simlock device is not used directly', async () => {
  const r = runner({
    'simlock whoami': 'Principal: caller',
    'simlock list --leases': '[]',
    'simlock list --devices': JSON.stringify(devices),
    'xcrun simctl list devices booted --json': JSON.stringify({ devices: { iOS: [{ udid: ios }] } }),
  });
  await assert.rejects(installArtifact('ios', '/app.app', null, opts, r.command), /no simlock ios lease/i);
  await assert.rejects(installArtifact('ios', '/app.app', null, { ...opts, device: ios }, r.command), /no simlock ios lease/i);
  assert.ok(!r.calls.some((c) => c.startsWith('xcrun simctl install')));
});

test('Android selects the single authorized adb device and keeps reverse and deep-link arguments', async () => {
  const r = runner({ 'adb devices': 'List of devices attached\nemulator-5554\tdevice\nphone\tunauthorized\n' });
  assert.equal(await installArtifact('android', '/app.apk', 'dev.example.app', { ...opts, port: 8097 }, r.command), 'emulator-5554');
  assert.deepEqual(r.calls.slice(2), [
    'adb -s emulator-5554 install -r /app.apk',
    'adb -s emulator-5554 reverse tcp:8097 tcp:8097',
    "adb -s emulator-5554 shell am start -a android.intent.action.VIEW -d 'exp+myapp://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8097'",
  ]);
});

test('Android requires --device with multiple connected devices', async () => {
  const r = runner({ 'adb devices': 'List of devices attached\na\tdevice\nb\tdevice\n' });
  await assert.rejects(installArtifact('android', '/app.apk', null, opts, r.command), /pass --device/);
  assert.equal(await installArtifact('android', '/app.apk', null, { ...opts, device: 'b' }, r.command), 'b');
  assert.equal(r.calls.at(-1), 'adb -s b install -r /app.apk');
});
