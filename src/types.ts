export type Platform = 'ios' | 'android';
export type Variant = 'debug' | 'release';
export type JobState = 'awaiting_source' | 'queued' | 'running' | 'succeeded' | 'failed';

export interface Toolchain {
  xcode?: string;
  java?: string;
  androidSdk?: boolean;
}

export interface WorkerCaps {
  platforms: Platform[];
  toolchain: Toolchain;
  slots: number;
  cpus: number;
  freeDiskGB: number;
  warm: string[]; // "<projectId>/<platform>"
}

export interface BuildRequest {
  project: string;      // projectId
  projectName: string;
  platform: Platform;
  variant: Variant;
  fingerprint: string;
  toolchain: string;    // e.g. "xcode-27.1" | "java-21"
  sourceHash?: string;
  /** Absolute path of the source root (git top level) on the client host; usable when a worker shares the host. */
  sourcePath?: string;
  /** The app's directory relative to the source root ("." unless it is a monorepo package). */
  appDir?: string;
  /** Environment the app config reads (APP_VARIANT, EXPO_PUBLIC_*): prebuild and fingerprint run with it. */
  env?: Record<string, string>;
  clientHost: string;
}

export interface ArtifactMeta {
  key: string;
  project: string;
  projectName: string;
  platform: Platform;
  variant: Variant;
  fingerprint: string;
  toolchain: string;
  file: string;   // file/dir name inside store/<key>/
  size: number;
  createdAt: number;
  builtBy: string;
  durationMs: number;
}

export interface JobView {
  id: string;
  key: string;
  project: string;
  projectName: string;
  platform: Platform;
  variant: Variant;
  toolchain: string;
  fingerprint: string;
  state: JobState;
  workerId: string | null;
  attempts: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  sourceKind: 'path' | 'upload' | null;
  sourcePath: string | null;
  clientHost: string;
  sourceHash: string | null;
  appDir: string;
  env: Record<string, string>;
}
