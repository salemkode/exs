import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Thin client for the coordinator's HTTP API. Used by the CLI, workers and tests. */
export class Api {
  readonly base: string;
  readonly token: string;
  constructor(base: string, token: string) {
    this.base = base.replace(/\/$/, '');
    this.token = token;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, ...extra };
  }

  async json<T = any>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: this.headers(body === undefined ? {} : { 'content-type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    if (!res.ok) throw new ApiError(res.status, parseErr(text) ?? `${res.status} ${res.statusText}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async text(path: string): Promise<string> {
    const res = await fetch(this.base + path, { headers: this.headers() });
    if (!res.ok) throw new ApiError(res.status, parseErr(await res.text()) ?? String(res.status));
    return res.text();
  }

  async postText(path: string, text: string): Promise<void> {
    const res = await fetch(this.base + path, { method: 'POST', headers: this.headers({ 'content-type': 'text/plain' }), body: text });
    if (!res.ok) throw new ApiError(res.status, parseErr(await res.text()) ?? String(res.status));
    await res.arrayBuffer();
  }

  async upload<T = any>(path: string, file: string, method = 'PUT'): Promise<T> {
    const { size } = await stat(file);
    const res = await fetch(this.base + path, {
      method,
      headers: this.headers({ 'content-type': 'application/gzip', 'content-length': String(size) }),
      body: Readable.toWeb(createReadStream(file)) as ReadableStream,
      // @ts-expect-error: required by undici for streaming request bodies
      duplex: 'half',
    });
    const text = await res.text();
    if (!res.ok) throw new ApiError(res.status, parseErr(text) ?? String(res.status));
    return (text ? JSON.parse(text) : {}) as T;
  }

  async download(path: string, dest: string): Promise<void> {
    const res = await fetch(this.base + path, { headers: this.headers() });
    if (!res.ok || !res.body) throw new ApiError(res.status, parseErr(await res.text()) ?? String(res.status));
    await mkdir(dirname(dest), { recursive: true });
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(dest));
  }
}

function parseErr(text: string): string | null {
  try { return JSON.parse(text).error ?? null; } catch { return text || null; }
}
