import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual } from 'node:crypto';

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Handler = (c: Ctx) => Promise<unknown> | unknown;
interface Route { method: string; re: RegExp; names: string[]; handler: Handler }

export class Router {
  private routes: Route[] = [];
  on(method: string, pattern: string, handler: Handler): this {
    const names: string[] = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; }) + '$');
    this.routes.push({ method, re, names, handler });
    return this;
  }

  listen(port: number, host: string, token: string): Promise<Server> {
    const server = createServer((req, res) => void this.handle(req, res, token));
    server.requestTimeout = 0; // uploads and long-polls
    server.headersTimeout = 60_000;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/v1/health' && !authorized(req, token)) throw new HttpError(401, 'bad or missing token');
      for (const r of this.routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
        const out = await r.handler({ req, res, params, query: url.searchParams });
        if (!res.headersSent && !res.writableEnded) sendJson(res, 200, out ?? {});
        return;
      }
      throw new HttpError(404, `no route ${req.method} ${url.pathname}`);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error('[exs] request failed', e);
      if (!res.headersSent) sendJson(res, status, { error: (e as Error).message });
      else res.destroy();
    }
  }
}

function authorized(req: IncomingMessage, token: string): boolean {
  const h = req.headers.authorization ?? '';
  const got = Buffer.from(h.replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

export async function readJson<T = any>(req: IncomingMessage, limit = 1 << 20): Promise<T> {
  return JSON.parse((await readText(req, limit)) || '{}') as T;
}

export async function readText(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readToFile(req: IncomingMessage, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  await pipeline(req, createWriteStream(dest));
}
