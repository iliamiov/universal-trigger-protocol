import crypto from "node:crypto";
import { parseStrictJson, TriggerError, readLimited, safeFetch, validateFetchUrl } from "@universaltrigger/core";
import type { ClientOptions } from "./client.ts";

export type UcpOptions = ClientOptions & { ucpAgentProfile: string };

export interface Total {
  type: string;
  amount: number;
  display_text?: string;
}

export interface FulfillmentMethod {
  id: string;
  type: string;
  line_item_ids: string[];
  selected_destination_id?: string | null;
  destinations?: Record<string, unknown>[];
  groups?: { id: string; selected_option_id?: string | null; options?: { id: string; totals?: Total[] }[] }[];
}

/** The parts of a UCP checkout this client reads (UCP 2026-08-25). */
export interface Checkout {
  ucp?: { capabilities?: Record<string, unknown>; payment_handlers?: Record<string, { id: string; config?: unknown }[]> };
  id: string;
  status: string;
  currency: string;
  /** A line with a `parent_id` is part of a bundle: it describes its parent and isn't bought separately. */
  line_items: { id: string; item: { id: string; title: string }; quantity: number; parent_id?: string }[];
  totals: Total[];
  fulfillment?: { methods?: FulfillmentMethod[] };
  continue_url?: string;
  order?: { id: string; permalink_url: string };
}

/** A shop's UCP calls. They mean the same over REST and MCP, so nothing outside this file knows which one is used. */
export interface Shop {
  /** Whether it can look up products as well as sell them. */
  hasCatalog: boolean;
  getProduct(request: object): Promise<{ product?: unknown }>;
  create(checkout: object): Promise<Checkout>;
  get(id: string): Promise<Checkout>;
  update(id: string, checkout: object): Promise<Checkout>;
  complete(id: string, checkout: object, key: string): Promise<Checkout>;
  cancel(id: string): Promise<Checkout>;
}

/**
 * A call that gave no usable answer. `refused` is true only for a clear "no", which proves the shop didn't act on it.
 * Otherwise the shop may have done what was asked.
 */
export class ShopError extends TriggerError {
  readonly refused: boolean;
  constructor(message: string, refused: boolean) {
    super("ERR_UCP", message);
    this.refused = refused;
  }
}

/** Statuses that mean "busy" or "already working on it", not "no". */
const NOT_A_REFUSAL = [408, 409, 425, 429];
const httpError = (status: number) =>
  new ShopError(`The shop's checkout returned ${status}`, status >= 400 && status < 500 && !NOT_A_REFUSAL.includes(status));

/** Shops can answer "OK" with an error and no checkout. That says too little to prove that nothing happened. */
function readCheckout(reply: unknown): Checkout {
  const checkout = reply as Checkout | null;
  if (typeof checkout?.id !== "string" || typeof checkout.status !== "string") {
    throw new ShopError("The shop answered without a checkout", false);
  }
  return checkout;
}

/** A product with many options, or an MCP reply, which carries everything twice, can be far over the usual 64 KB. */
const MAX_REPLY_BYTES = 1_048_576;

function restShop(endpoint: string, hasCatalog: boolean, opts: UcpOptions): Shop {
  const base = endpoint.replace(/\/$/, "");
  const call = async (method: string, path: string, body?: object, key?: string): Promise<unknown> => {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "UCP-Agent": `profile="${opts.ucpAgentProfile}"`,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
    };
    const { res } = await safeFetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) }, opts);
    if (!res.ok) throw httpError(res.status);
    return parseStrictJson(await readLimited(res, MAX_REPLY_BYTES));
  };
  const session = (id: string) => `/checkout-sessions/${encodeURIComponent(id)}`;
  return {
    hasCatalog,
    getProduct: async (request) => (await call("POST", "/catalog/product", request)) as { product?: unknown },
    create: async (checkout) => readCheckout(await call("POST", "/checkout-sessions", checkout, crypto.randomUUID())),
    get: async (id) => readCheckout(await call("GET", session(id))),
    update: async (id, checkout) => readCheckout(await call("PUT", session(id), checkout, crypto.randomUUID())),
    complete: async (id, checkout, key) => readCheckout(await call("POST", `${session(id)}/complete`, checkout, key)),
    cancel: async (id) => readCheckout(await call("POST", `${session(id)}/cancel`, {}, crypto.randomUUID())),
  };
}

interface RpcReply {
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code?: unknown };
}

/** The MCP versions that open with a handshake. Shopify speaks these. */
const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18"];
/** From this version on, MCP has no handshake or sessions, and every request describes itself. */
const STATELESS_VERSION = "2026-07-28";
const CLIENT_INFO = { name: "ucp-client", version: "0.1" };
/** JSON-RPC's own errors for a request it didn't run: bad JSON, bad request, unknown method, bad parameters. */
const NEVER_RAN = [-32700, -32600, -32601, -32602];

/** Reads the reply to request `id`, sent either as plain JSON or as an event stream with other messages before it. */
async function readRpc(res: Response, id: number): Promise<RpcReply | null> {
  const matches = (message: RpcReply | null) => (message?.id === id && (message.result || message.error) ? message : null);
  if (!/^text\/event-stream\b/i.test(res.headers.get("content-type") ?? "")) {
    return matches(parseStrictJson<RpcReply | null>(await readLimited(res, MAX_REPLY_BYTES)));
  }
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_REPLY_BYTES) throw new TriggerError("ERR_PAYLOAD_TOO_LARGE", `Response is larger than ${MAX_REPLY_BYTES} bytes`);
    text += decoder.decode(chunk, { stream: true });
    const events = text.split(/\r?\n\r?\n/);
    text = events.pop() as string; // Not finished yet.
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
      const reply = data.length > 0 && matches(parseStrictJson<RpcReply | null>(data.join("\n")));
      if (reply) return reply; // The shop may keep the stream open, so don't wait for it to end.
    }
  }
  return null;
}

function mcpShop(endpoint: string, hasCatalog: boolean, opts: UcpOptions): Shop {
  /** Headers every request needs once connected. Null until then. */
  let session: Record<string, string> | null = null;
  let stateless = false;
  let lastId = 0;

  const post = async (message: object, headers: Record<string, string> = {}) => {
    const all = { Accept: "application/json, text/event-stream", "Content-Type": "application/json", ...headers };
    return (await safeFetch(endpoint, { method: "POST", headers: all, body: JSON.stringify({ jsonrpc: "2.0", ...message }) }, opts)).res;
  };

  const request = async (method: string, params: object, headers?: Record<string, string>) => {
    const id = (lastId += 1);
    const res = await post({ id, method, params }, headers);
    // The HTTP status decides, as UCP says. The JSON-RPC error only matters when a shop reports one with a 200.
    if (!res.ok) return { res, error: httpError(res.status) };
    const reply = await readRpc(res, id);
    if (reply?.result) return { res, result: reply.result };
    const code = reply?.error?.code;
    return { res, error: new ShopError(`The shop's checkout returned ${reply ? `error ${Number(code)}` : "no answer"}`, NEVER_RAN.includes(code as number)) };
  };

  const connect = async (): Promise<Record<string, string>> => {
    const [protocolVersion] = HANDSHAKE_VERSIONS;
    const { res, result, error } = await request("initialize", { protocolVersion, capabilities: {}, clientInfo: CLIENT_INFO });
    if (error && !error.refused) throw error;
    stateless = Boolean(error);
    if (stateless) return { "MCP-Protocol-Version": STATELESS_VERSION, "Mcp-Method": "tools/call" };
    const version = result?.protocolVersion as string;
    if (!HANDSHAKE_VERSIONS.includes(version)) throw new ShopError("The shop speaks an MCP version this app doesn't", true);
    const sessionId = res.headers.get("mcp-session-id");
    const headers = { "MCP-Protocol-Version": version, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) };
    // It has no reply to read, and a shop that dislikes it will say so on the next call.
    await post({ method: "notifications/initialized" }, headers).then((sent) => sent.body?.cancel()).catch(() => {});
    return headers;
  };

  const tool = async (name: string, args: object, key?: string): Promise<unknown> => {
    const meta = { "ucp-agent": { profile: opts.ucpAgentProfile }, ...(key ? { "idempotency-key": key } : {}) };
    const send = async () => {
      session ??= await connect();
      const _meta = {
        "io.modelcontextprotocol/protocolVersion": STATELESS_VERSION,
        "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
        "io.modelcontextprotocol/clientCapabilities": {},
      };
      const params = { name, arguments: { meta, ...args }, ...(stateless ? { _meta } : {}) };
      return request("tools/call", params, { ...session, ...(stateless ? { "Mcp-Name": name } : {}) });
    };
    let answer = await send();
    if (answer.res.status === 404 && session?.["Mcp-Session-Id"]) {
      // MCP's way to say that the session has ended and this request wasn't run. The repeat is identical.
      session = null;
      answer = await send();
    }
    if (answer.error) throw answer.error;
    // Shopify marks "not found" and similar as `isError`, but UCP's own reply is still in here and says more.
    const { structuredContent } = answer.result as { structuredContent?: unknown };
    if (typeof structuredContent !== "object" || !structuredContent) throw new ShopError("The shop answered without any data", false);
    return structuredContent;
  };

  return {
    hasCatalog,
    getProduct: async (catalog) => (await tool("get_product", { catalog })) as { product?: unknown },
    create: async (checkout) => readCheckout(await tool("create_checkout", { checkout })),
    get: async (id) => readCheckout(await tool("get_checkout", { id })),
    update: async (id, checkout) => readCheckout(await tool("update_checkout", { id, checkout })),
    complete: async (id, checkout, key) => readCheckout(await tool("complete_checkout", { id, checkout }, key)),
    cancel: async (id) => readCheckout(await tool("cancel_checkout", { id }, crypto.randomUUID())),
  };
}

/** Finds the shop's checkout from its domain. Uses REST if it's offered, because it takes fewer steps, and MCP if not. */
export async function findShop(origin: string, opts: UcpOptions): Promise<Shop | null> {
  const { res } = await safeFetch(`${origin}/.well-known/ucp`, { headers: { Accept: "application/json" } }, opts);
  if (!res.ok) return null;
  const { ucp } = parseStrictJson<{ ucp?: Record<string, Record<string, { transport?: string; endpoint?: string }[]>> }>(await readLimited(res));
  if (!ucp?.capabilities?.["dev.ucp.shopping.checkout"]) return null;
  const hasCatalog = Boolean(ucp.capabilities["dev.ucp.shopping.catalog.lookup"]);
  for (const [transport, open] of [["rest", restShop], ["mcp", mcpShop]] as const) {
    const service = ucp.services?.["dev.ucp.shopping"]?.find((item) => item.transport === transport && item.endpoint);
    if (service) return open(validateFetchUrl(service.endpoint as string, opts).href, hasCatalog, opts);
  }
  return null;
}
