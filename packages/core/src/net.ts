import net from "node:net";
import { TriggerError } from "./types.ts";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_BODY_BYTES = 65_536;

export interface NetOptions {
  allowLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}

/** Checks the URL text only. A public name that resolves to a private address is not caught. */
export function validateFetchUrl(urlStr: string, opts?: { allowLocalhost?: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new TriggerError("ERR_SSRF_BLOCKED", `Invalid URL: "${urlStr}"`);
  }

  // "localhost." is the same host as "localhost", so the final dot must not hide it from the checks below.
  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const unbracketedHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const isLocalHost =
    unbracketedHost === "localhost" || unbracketedHost === "127.0.0.1" || unbracketedHost === "::1";

  if (parsed.protocol !== "https:") {
    if (!(opts?.allowLocalhost && parsed.protocol === "http:" && isLocalHost)) {
      throw new TriggerError("ERR_SSRF_BLOCKED", `Non-HTTPS URL scheme blocked: "${parsed.protocol}"`);
    }
  }

  if (opts?.allowLocalhost && isLocalHost) {
    return parsed;
  }

  if (
    unbracketedHost === "localhost" ||
    unbracketedHost.endsWith(".localhost") ||
    unbracketedHost.endsWith(".local") ||
    unbracketedHost.endsWith(".internal")
  ) {
    throw new TriggerError("ERR_SSRF_BLOCKED", `Local/internal hostname blocked: "${unbracketedHost}"`);
  }

  // Block ALL raw IP literals (IPv4 and IPv6, including IMDS, loopback, RFC 1918, ULA, CGNAT)
  if (net.isIP(unbracketedHost) !== 0) {
    throw new TriggerError("ERR_SSRF_BLOCKED", `Raw IP literal blocked in URL: "${unbracketedHost}"`);
  }

  // Also reject decimal/hex/octal obfuscated IPv4 literals (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(unbracketedHost)) {
    throw new TriggerError("ERR_SSRF_BLOCKED", `Numeric IP literal blocked: "${unbracketedHost}"`);
  }

  return parsed;
}

/** Sends a request, checking every redirect before following it. Allows none by default. */
export async function safeFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  opts: NetOptions & { maxRedirects?: number } = {},
): Promise<{ res: Response; finalUrl: URL }> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const maxRedirects = opts.maxRedirects ?? 0;
  let current = validateFetchUrl(url, opts);
  for (let hop = 0; ; hop += 1) {
    const res = await fetchImpl(current.href, { ...init, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    if (!REDIRECT_STATUSES.has(res.status)) return { res, finalUrl: current };
    const location = res.headers.get("location");
    if (hop >= maxRedirects || !location) {
      throw new TriggerError("ERR_TOO_MANY_REDIRECTS", `Redirect not allowed from ${current.href}`);
    }
    if (!URL.canParse(location, current)) {
      throw new TriggerError("ERR_SSRF_BLOCKED", "Redirect to an invalid URL");
    }
    current = validateFetchUrl(new URL(location, current).href, opts);
  }
}

/** Reads a response body, stopping once it passes `maxBytes` (64 KB by default). */
export async function readLimited(res: Response, maxBytes = MAX_BODY_BYTES): Promise<string> {
  if (!res.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new TriggerError("ERR_PAYLOAD_TOO_LARGE", `Response is larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
