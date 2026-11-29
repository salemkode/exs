import { createHash } from 'node:crypto';
import type { Platform, Variant } from './types.ts';

export interface KeyInput {
  fingerprint: string;
  platform: Platform;
  variant: Variant;
  toolchain: string;
  sourceHash?: string;
  env?: Record<string, string>;
}

/** Bump when the build recipe changes what a key produces (v2: ad-hoc signed simulator builds). */
export const KEY_VERSION = 'exs-v2';

export function envString(env: Record<string, string> = {}): string {
  return Object.keys(env).sort().map((k) => `${k}=${env[k]}`).join('\n');
}

/** The identity of a native binary. Same key ⇒ byte-for-byte interchangeable build. */
export function buildKey(i: KeyInput): string {
  if (i.variant === 'release' && !i.sourceHash) {
    throw new Error('release builds embed JS, so the key needs sourceHash');
  }
  const parts = [KEY_VERSION, i.fingerprint, i.platform, i.variant, i.toolchain];
  // Release builds embed the JS bundle, which inlines env (EXPO_PUBLIC_*). Debug builds load JS from Metro,
  // so env only matters through the native config, and the fingerprint already covers that.
  if (i.variant === 'release') parts.push(i.sourceHash!, envString(i.env));
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}
