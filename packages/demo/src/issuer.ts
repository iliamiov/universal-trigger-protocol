import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { generateEd25519Keypair, MAX_BODY_BYTES, TriggerError, TASK_MEDIA_TYPE } from "@universaltrigger/core";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export type Handler = (req: Request, res: http.ServerResponse) => void | Promise<void>;

export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(12).toString("base64url")}`;
export const now = () => Math.floor(Date.now() / 1000);

/** New keys on every start. A real business would keep its key in a key store. */
export function createIssuer(origin: string) {
  const kid = "demo-1";
  const { publicJwk, privateKey } = generateEd25519Keypair(kid);
  return { origin, kid, privateKey, keys: [publicJwk], metadata: { universaltrigger: "0.1", issuer: origin, keys: [publicJwk] } };
}
export type Issuer = ReturnType<typeof createIssuer>;

export function send(res: http.ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Vary: "Accept",
  });
  res.end(body);
}
export const sendJson = (res: http.ServerResponse, status: number, value: unknown) =>
  send(res, status, "application/json", JSON.stringify(value));
export const sendHtml = (res: http.ServerResponse, body: string, status = 200) => send(res, status, "text/html; charset=utf-8", body);

export const wantsTask = (req: Request) => (req.headers.accept ?? "").includes(TASK_MEDIA_TYPE);

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f1ec;color:#1b1a17;font:18px/1.5 system-ui,sans-serif}
main{width:min(440px,88vw);padding:40px 0;text-align:center}
h1{font-size:34px;line-height:1.15;margin:0 0 10px;letter-spacing:-.02em}
p{margin:0 0 16px;color:#5b574e}
.qr{width:260px;margin:24px auto 16px;padding:10px;background:#fff;border-radius:18px}
.qr svg{display:block;width:100%}
.code{font-size:44px;font-weight:700;color:#1b1a17;letter-spacing:.08em;margin:0}
.small{font-size:14px;overflow-wrap:anywhere}
button{font:inherit;font-weight:600;padding:12px 22px;border:0;border-radius:12px;background:#1b1a17;color:#fff;cursor:pointer}
</style><main>${body}</main></html>`;
}

export interface RunningServer {
  origin: string;
  close(): Promise<void>;
}

/** Starts a localhost-only server. The origin is known before the handler is built, because it gets signed. */
export async function startServer(port: number, build: (origin: string) => Handler): Promise<RunningServer> {
  let handler: Handler | undefined;
  const server = http.createServer(async (raw, res) => {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of raw) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, "Too large");
        chunks.push(chunk as Buffer);
      }
      const url = new URL(raw.url ?? "/", "http://127.0.0.1");
      await handler?.(
        {
          method: raw.method ?? "GET",
          path: url.pathname,
          query: url.searchParams,
          headers: raw.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        },
        res,
      );
    } catch (err) {
      const status = err instanceof HttpError ? err.status : err instanceof TriggerError ? 400 : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "Server error" : (err as Error).message });
      else res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  handler = build(origin);
  return {
    origin,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
