import { toolchainFor } from './toolchain.ts';
import type { Platform, WorkerCaps } from './types.ts';

export interface SchedJob {
  project: string;
  platform: Platform;
  toolchain: string;
  sourceKind: 'path' | 'upload' | null;
  clientHost: string;
}

export interface SchedWorker {
  id: string;
  host: string;
  caps: WorkerCaps;
  running: number;
}

export function eligible(job: SchedJob, w: SchedWorker, minFreeDiskGB: number): boolean {
  if (!w.caps.platforms.includes(job.platform)) return false;
  if (toolchainFor(job.platform, w.caps.toolchain) !== job.toolchain) return false;
  if (w.caps.freeDiskGB < minFreeDiskGB) return false;
  if (w.running >= w.caps.slots) return false;
  if (job.sourceKind === 'path' && w.host !== job.clientHost) return false;
  return true;
}

export function score(job: SchedJob, w: SchedWorker): number {
  const warm = w.caps.warm.includes(`${job.project}/${job.platform}`) ? 100 : 0;
  return warm - 50 * (w.running / Math.max(1, w.caps.slots)) + w.caps.cpus;
}

/** Best worker for the job, or null if none is eligible right now. Ties go to the first listed. */
export function pickWorker(job: SchedJob, workers: SchedWorker[], minFreeDiskGB: number): string | null {
  let best: SchedWorker | null = null;
  let bestScore = -Infinity;
  for (const w of workers) {
    if (!eligible(job, w, minFreeDiskGB)) continue;
    const s = score(job, w);
    if (s > bestScore) { best = w; bestScore = s; }
  }
  return best?.id ?? null;
}
