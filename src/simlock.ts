// Prefer the caller's simlock lease and keep direct installs away from other callers' devices.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { devClientScheme, devClientUrl } from './appid.ts';
import type { Platform } from './types.ts';

const run = promisify(execFile);

async function runCommand(program: string, args: string[]) {
  return (await run(program, args, { maxBuffer: 32 * 1024 * 1024 })).stdout;
}

type Lease = { id: string; deviceId: string; requesterId: string; ownerId: string };
type Device = { id: string; address?: string; spec: { platform: Platform } };

/** null when simlock is not installed; otherwise the platform's simlock devices and which leases are the caller's. */
async function simlockState(platform: Platform, command: typeof runCommand) {
  const identity = await command('simlock', ['whoami']).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (identity === null) return null;
  const principal = identity.match(/^Principal:\s*(\S+)/m)?.[1];
  if (!principal) throw new Error('could not identify the simlock caller; run simlock whoami');
  const leases: Lease[] = JSON.parse(await command('simlock', ['list', '--leases']));
  const devices: Device[] = JSON.parse(await command('simlock', ['list', '--devices']));
  const managed = devices.filter((d) => d.spec.platform === platform && d.address).map((d) => d.address!);
  const claims = leases.flatMap((lease) => {
    const device = devices.find((d) => d.id === lease.deviceId);
    if (device?.spec.platform !== platform || !device.address) return [];
    return [{ address: device.address, own: lease.requesterId === principal || lease.ownerId === principal }];
  });
  return { managed, claims };
}

async function selectDevice(platform: Platform, requested: string | undefined, command: typeof runCommand) {
  const state = await simlockState(platform, command);
  const tool = platform === 'ios' ? 'simctl' : 'adb';
  const sameAddress = (a: string, b: string) => platform === 'ios' ? a.toUpperCase() === b.toUpperCase() : a === b;
  const specific = requested && !(platform === 'ios' && requested === 'booted') ? requested : undefined;
  if (state) {
    const matching = specific ? state.claims.filter(({ address }) => sameAddress(address, specific)) : state.claims;
    if (specific && matching.some(({ own }) => !own)) throw new Error(`${specific} is leased by another simlock caller`);
    const owned = matching.filter(({ own }) => own);
    if (owned.length > 1) throw new Error(`you hold ${owned.length} ${platform} leases; pass --device <address>`);
    if (owned.length === 1) {
      return { dev: owned[0].address, onDevice: (args: string[]) => command('simlock', [tool, ...args]) };
    }
    // simlock is in charge of devices here: without a lease, only a device simlock does not manage may be used directly.
    if (!specific || state.managed.some((address) => sameAddress(address, specific))) {
      throw new Error(`you hold no simlock ${platform} lease; lease one first (simlock lease, or the simlock MCP lease_simulator)` +
        `, or pass --device <${platform === 'ios' ? 'udid' : 'serial'}> of a device simlock does not manage`);
    }
  }
  const claim = state?.claims ?? [];

  let available: string[];
  if (platform === 'ios') {
    const list: { devices: Record<string, { udid: string }[]> } = JSON.parse(await command('xcrun', ['simctl', 'list', 'devices', 'booted', '--json']));
    available = Object.entries(list.devices)
      .filter(([runtime]) => /(?:^|\.)iOS(?:-|$)/.test(runtime))
      .flatMap(([, devices]) => devices.map(({ udid }) => udid));
  } else {
    available = (await command('adb', ['devices'])).split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^(\S+)\s+device\s*$/);
      return match ? [match[1]] : [];
    });
  }
  const choices = available.filter((address) => !claim.some((c) => sameAddress(c.address, address)));
  const dev = specific ? choices.find((address) => sameAddress(address, specific)) : choices[0];
  if (!dev) {
    const hint = platform === 'ios' ? 'boot a simulator in Xcode' : 'start an emulator and check adb devices';
    const target = platform === 'ios' ? 'booted iOS simulator' : 'connected Android device';
    throw new Error(`no ${target} available${specific ? ` for ${specific}` : ''}; ${hint} or lease one with simlock`);
  }
  if (!specific && choices.length > 1) throw new Error(`multiple ${platform} devices available; pass --device <address>`);
  return {
    dev,
    onDevice: (args: string[]) => platform === 'ios' ? command('xcrun', ['simctl', ...args]) : command('adb', args),
  };
}

export async function installArtifact(platform: Platform, artifact: string, appId: string | null,
  o: { device?: string; launch: boolean; port?: number; say: (s: string) => void; scheme?: typeof devClientScheme },
  command = runCommand) {
  const { dev, onDevice } = await selectDevice(platform, o.device, command);
  // A dev-client build pointed at a Metro port opens that bundle directly instead of the launcher screen.
  const scheme = o.port ? await (o.scheme ?? devClientScheme)(artifact) : null;
  if (o.port && !scheme) o.say('this build has no expo-dev-client URL scheme; launching without --port');
  if (platform === 'ios') {
    o.say(`installing on ${dev}`);
    await onDevice(['install', dev, artifact]);
    if (o.launch && scheme && appId) {
      // expo-dev-launcher reads --initialUrl from its launch arguments: no "Open in …?" prompt, unlike openurl.
      const url = `http://localhost:${o.port}`;
      o.say(`launching ${appId} on Metro ${url}`);
      await onDevice(['launch', '--terminate-running-process', dev, appId, '--initialUrl', url]);
    } else if (o.launch && appId) { o.say(`launching ${appId}`); await onDevice(['launch', dev, appId]); }
  } else {
    o.say(`installing on ${dev}`);
    await onDevice(['-s', dev, 'install', '-r', artifact]);
    if (o.port) await onDevice(['-s', dev, 'reverse', `tcp:${o.port}`, `tcp:${o.port}`]);
    if (o.launch && scheme) {
      const url = devClientUrl(scheme, 'localhost', o.port!);
      o.say(`opening ${url}`);
      await onDevice(['-s', dev, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`]);
    } else if (o.launch && appId) {
      o.say(`launching ${appId}`);
      await onDevice(['-s', dev, 'shell', 'monkey', '-p', appId, '-c', 'android.intent.category.LAUNCHER', '1']);
    }
  }
  return dev;
}
