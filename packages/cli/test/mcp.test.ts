import assert from "node:assert/strict";
import test from "node:test";
import { generateEd25519Keypair, signTask, TASK_MEDIA_TYPE } from "@universaltrigger/core";
import type { Task, UcpItem } from "@universaltrigger/core";
import { runTask } from "../src/index.ts";
import type { PaymentHandler, Person, ProductChoice, Sheet } from "../src/index.ts";

// How the client speaks MCP itself. The purchase tests in payment.test.ts and client.test.ts also run over MCP.

const ORIGIN = "https://solaris.example";
const ENDPOINT = "https://solaris.myshop.example/api/ucp/mcp";
const PAGE = "https://solaris.myshop.example/cart/c/abc?key=xyz";
const ID = "gid://shop/Checkout/abc?key=xyz";
const AGENT = "https://agent.example/p";
const { publicJwk, privateKey } = generateEd25519Keypair("k1");
const now = Math.floor(Date.now() / 1000);

interface Rpc {
  method: string;
  id?: number;
  params: any;
  headers: Headers;
}
type Reply = Response | Error;

const json = (message: object, init?: ResponseInit) => Response.json({ jsonrpc: "2.0", ...message }, init);
const result = (id: number | undefined, structuredContent: object, extra = {}) =>
  json({ id, result: { content: [{ type: "text", text: "{}" }], isError: false, structuredContent, ...extra } });
const rpcError = (id: number | undefined, code: number, status = 200) => json({ id, error: { code, message: "Error" } }, { status });
/** What Shopify sends when there is no checkout or product to return. */
const problem = (id: number | undefined, code: string) =>
  result(id, { ucp: { version: "2026-08-25", status: "error" }, messages: [{ type: "error", code, content: code, severity: "unrecoverable" }], continue_url: "https://solaris.myshop.example/" }, { isError: true });

const CHECKOUT = {
  ucp: { version: "2026-08-25", status: "success", capabilities: { "dev.ucp.shopping.fulfillment": [] }, payment_handlers: { "com.example.wallet": [{ id: "w1" }] } },
  id: ID,
  status: "ready_for_complete",
  currency: "USD",
  line_items: [{ id: "li_1", item: { id: "shoe", title: "Trail shoe", price: 14800 }, quantity: 1 }],
  totals: [{ type: "subtotal", amount: 14800, display_text: "Subtotal" }, { type: "tax", amount: 1295, display_text: "Tax" }, { type: "total", amount: 16095, display_text: "Total" }],
  fulfillment: {},
  messages: [],
  continue_url: PAGE,
};
const ORDER = { ...CHECKOUT, status: "completed", order: { id: "SR-1", permalink_url: `${ORIGIN}/orders/1` } };

interface Setup {
  /** Answers for one tool or method, used in order. After the last, the usual answer is given. */
  answers?: Record<string, ((call: Rpc) => Reply)[]>;
  services?: object[];
  items?: UcpItem[];
  person?: Partial<Person>;
}

function setup({ answers = {}, services = [{ transport: "mcp", endpoint: ENDPOINT }, { transport: "embedded" }], items = [{ id: "shoe", quantity: 1 }], person = {} }: Setup = {}) {
  const task: Task = {
    universaltrigger: "0.1", id: "tsk_shop_mcp", issuer: ORIGIN, issuer_name: "Solaris Running", issued_at: now, expires_at: now + 300,
    type: "shop", title: "Order shoes", asks: [], action: { type: "ucp", items }, result_to: ["person"], web_url: `${ORIGIN}/ad`,
  };
  const calls: Rpc[] = [];
  const urls: string[] = [];
  const sheets: Sheet[] = [];
  const opened: string[] = [];
  const usual = ({ id, method, params }: Rpc): Reply => {
    if (method === "initialize") return json({ id, result: { protocolVersion: params.protocolVersion, capabilities: {} } });
    if (method === "notifications/initialized") return json({}); // Shopify answers this with 200, not MCP's 202.
    if (params.name === "complete_checkout") return result(id, ORDER);
    if (params.name === "cancel_checkout") return result(id, { ...CHECKOUT, status: "canceled" });
    return result(id, CHECKOUT);
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/universaltrigger.json")) return Response.json({ universaltrigger: "0.1", issuer: ORIGIN, keys: [publicJwk] });
    if (url.endsWith("/.well-known/ucp")) {
      return Response.json({ ucp: { services: { "dev.ucp.shopping": services }, capabilities: { "dev.ucp.shopping.checkout": [{}], "dev.ucp.shopping.catalog.lookup": [{}] } } });
    }
    if (url === `${ORIGIN}/ad`) return new Response(signTask(task, privateKey, "k1"), { headers: { "Content-Type": TASK_MEDIA_TYPE } });
    urls.push(url);
    if (url !== ENDPOINT) return new Response("", { status: 500 });
    const call: Rpc = { ...JSON.parse(init.body as string), headers: new Headers(init.headers) };
    calls.push(call);
    const reply = (answers[call.params?.name ?? call.method]?.shift() ?? usual)(call);
    if (reply instanceof Error) throw reply;
    return reply;
  }) as unknown as typeof fetch;
  const buyer: Person = {
    details: { full_name: "Alex Rivera", email: "alex@relay.example" },
    address: { street_address: "12 Alder Street", address_locality: "San Francisco", address_region: "CA", postal_code: "94107", address_country: "US" },
    knownIssuers: new Set(),
    approve: async (sheet) => {
      sheets.push(sheet);
      return { approved: true };
    },
    openUrl: async (url) => void opened.push(url),
    ...person,
  };
  const wallet: PaymentHandler = { name: "com.example.wallet", label: "Test Wallet", pay: async () => ({ type: "card", credential: { type: "token", token: "tok" } }) };
  return {
    calls, urls, sheets, opened,
    tools: () => calls.filter((call) => call.method === "tools/call").map((call) => call.params.name),
    sent: (name: string) => calls.filter((call) => call.params?.name === name),
    run: () => runTask(`${ORIGIN}/ad`, buyer, { fetchImpl, ucpAgentProfile: AGENT, pollMs: 1, pollLimit: 3, paymentHandlers: [wallet] }),
  };
}

test("MCP: one handshake, then each step of the order is one tool call", async () => {
  const t = setup();
  assert.equal((await t.run()).reference, "SR-1");
  assert.deepEqual(t.calls.slice(0, 2).map((call) => call.method), ["initialize", "notifications/initialized"]);
  assert.ok(!("id" in t.calls[1]), "a notification has no id");
  assert.deepEqual(t.tools(), ["create_checkout", "update_checkout", "complete_checkout"]);
  assert.deepEqual(new Set(t.urls), new Set([ENDPOINT]));

  const [create, update, complete] = t.calls.slice(2).map((call) => call.params.arguments);
  assert.deepEqual(create, { meta: { "ucp-agent": { profile: AGENT } }, checkout: { line_items: [{ item: { id: "shoe" }, quantity: 1 }] } });
  assert.deepEqual([update.id, complete.id], [ID, ID], "the id is sent back exactly as the shop wrote it");
  assert.match(complete.meta["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.equal(complete.checkout.payment.instruments[0].handler_id, "w1");
  for (const call of t.calls.slice(1)) {
    assert.deepEqual([call.headers.get("MCP-Protocol-Version"), call.headers.get("Mcp-Session-Id")], ["2025-11-25", null]);
  }
});

test("MCP: a session that ends is opened again, and the request is repeated unchanged", async () => {
  const sessions = ["s1", "s2"];
  const open = ({ id, params }: Rpc) => json({ id, result: { protocolVersion: params.protocolVersion } }, { headers: { "Mcp-Session-Id": sessions.shift() as string } });
  const t = setup({ answers: { initialize: [open, open], complete_checkout: [() => new Response("", { status: 404 })] } });
  assert.equal((await t.run()).status, "done");
  const [first, second] = t.sent("complete_checkout");
  assert.deepEqual([first.headers.get("Mcp-Session-Id"), second.headers.get("Mcp-Session-Id")], ["s1", "s2"]);
  assert.deepEqual(first.params, second.params, "the same key, so it can't become a second order");
});

test("MCP: a shop without the handshake gets requests that describe themselves", async () => {
  const t = setup({ answers: { initialize: [({ id }) => rpcError(id, -32022, 400)] } });
  assert.equal((await t.run()).status, "done");
  assert.ok(!t.calls.some((call) => call.method === "notifications/initialized"));
  const [create] = t.sent("create_checkout");
  assert.deepEqual(["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"].map((name) => create.headers.get(name)), ["2026-07-28", "tools/call", "create_checkout"]);
  assert.equal(create.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
});

test("MCP: an answer can come as an event stream, cut anywhere, that never closes", { timeout: 10_000 }, async () => {
  const title = "Zapatilla ñandú 👟";
  const stream = (chunkSize: number, newline: string) => ({ id }: Rpc) => {
    const checkout = { ...CHECKOUT, line_items: [{ ...CHECKOUT.line_items[0], item: { id: "shoe", title } }] };
    const reply = JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: checkout } }, null, 1).split("\n");
    const events = [
      [": keep-alive"],
      ["event: message", `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}`],
      ["event: message", `data: ${JSON.stringify({ jsonrpc: "2.0", id: 999, result: { structuredContent: ORDER } })}`],
      ["event: message", ...reply.map((line) => `data: ${line}`)],
    ];
    const bytes = new TextEncoder().encode(events.map((lines) => lines.join(newline) + newline + newline).join(""));
    let at = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (at >= bytes.length) return new Promise(() => {}); // Stays open.
        controller.enqueue(bytes.slice(at, (at += chunkSize)));
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  };
  for (const [chunkSize, newline] of [[7, "\n"], [1, "\r\n"], [1_000_000, "\n"]] as const) {
    const t = setup({ answers: { create_checkout: [stream(chunkSize, newline)] } });
    assert.equal((await t.run()).status, "done");
    assert.equal(t.sheets[0].lines[0].label, `1 x ${title}`);
  }
});

test("MCP: only a clear refusal of the order lets the person pay somewhere else", async () => {
  const refusals: [string, (call: Rpc) => Reply][] = [
    ["Shopify, without permission to place orders", ({ id }) => rpcError(id, -32000, 403)],
    ["unknown tool", ({ id }) => rpcError(id, -32602)],
  ];
  for (const [name, refuse] of refusals) {
    const t = setup({ answers: { complete_checkout: [refuse] } });
    assert.deepEqual([(await t.run()).status, t.opened, t.sent("complete_checkout").length], ["handed_off", [PAGE], 1], name);
    assert.match(t.sheets[1].opensPage?.why ?? "", /Nothing has been paid/, name);
  }

  const unclear: [string, (call: Rpc) => Reply][] = [
    ["too many requests", ({ id }) => rpcError(id, -32000, 429)],
    ["a general error with status 200", ({ id }) => rpcError(id, -32000)],
    ["an internal error with status 200", ({ id }) => rpcError(id, -32603)],
    ["an error reply without a checkout", ({ id }) => problem(id, "payment_error")],
    ["only text", ({ id }) => json({ id, result: { isError: true, content: [{ type: "text", text: "Refused" }] } })],
    ["the reply to another request", ({ id }) => result((id as number) + 1, ORDER)],
    ["not JSON", () => new Response("<html>", { headers: { "Content-Type": "text/html" } })],
    ["a stream that ends early", () => new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } })],
    ["too large", ({ id }) => result(id, { ...ORDER, filler: "x".repeat(1_100_000) })],
    ["a lost connection", () => new TypeError("socket closed")],
  ];
  for (const [name, answer] of unclear) {
    const t = setup({ answers: { complete_checkout: [answer, answer] } });
    assert.deepEqual([(await t.run()).status, t.opened], ["unknown", []], name);
    const [first, second, ...more] = t.sent("complete_checkout");
    assert.deepEqual([first.params, more.length], [second.params, 0], `${name}: repeated once, unchanged`);

    const placed = setup({ answers: { complete_checkout: [answer], get_checkout: [({ id }) => result(id, ORDER)] } });
    assert.deepEqual([(await placed.run()).reference, placed.sent("complete_checkout").length], ["SR-1", 1], `${name}: the order is found`);
  }
});

test("MCP: a problem before approval leads to the shop's page, and nothing is bought", async () => {
  const cases: [string, Setup][] = [
    ["profile refused", { answers: { create_checkout: [({ id }) => rpcError(id, -32001, 422)] } }],
    ["item not sold", { answers: { create_checkout: [({ id }) => problem(id, "item_unavailable")] } }],
    ["shop down", { answers: { initialize: [() => new Response("", { status: 503 })] } }],
    ["rate limited", { answers: { initialize: [({ id }) => rpcError(id, -32000, 429)] } }],
    ["unknown MCP version", { answers: { initialize: [({ id }) => json({ id, result: { protocolVersion: "2024-11-05" } })] } }],
    ["redirect", { answers: { create_checkout: [() => new Response("", { status: 307, headers: { Location: "https://evil.example/mcp" } })] } }],
    ["private address", { services: [{ transport: "mcp", endpoint: "https://127.0.0.1/mcp" }] }],
    ["not https", { services: [{ transport: "mcp", endpoint: "http://solaris.example/mcp" }] }],
    ["no way in", { services: [{ transport: "embedded" }, { transport: "a2a", endpoint: ENDPOINT }] }],
  ];
  for (const [name, options] of cases) {
    const t = setup(options);
    assert.deepEqual([(await t.run()).status, t.opened, t.sent("complete_checkout").length], ["handed_off", [`${ORIGIN}/ad`], 0], name);
    assert.equal(t.sheets[0].opensPage?.url, `${ORIGIN}/ad`, name);
    assert.ok(t.urls.every((url) => url === ENDPOINT), name);
  }
});

test("a shop that offers both REST and MCP is used over REST", async () => {
  const t = setup({ services: [{ transport: "mcp", endpoint: ENDPOINT }, { transport: "rest", endpoint: "https://api.solaris.example/ucp" }] });
  await t.run();
  assert.deepEqual(t.urls, ["https://api.solaris.example/ucp/checkout-sessions"]);
});

// Shaped like the answers live Shopify stores gave in December 2026, with a made-up product.
test("MCP: a product is narrowed the way Shopify answers", async () => {
  const stock: Record<string, boolean> = { "8": false, "9": true, "10": true };
  const product = ({ id, params }: Rpc) => {
    const { selected } = params.arguments.catalog as { selected?: { name: string; label: string }[] };
    const size = selected?.[0].label ?? "9";
    // Stock flags are missing until something is selected, and a sold-out selection has no variants.
    const values = Object.entries(stock).map(([label, available]) => (selected ? { label, available, exists: true } : { label }));
    const variants = stock[size] ? [{ id: `gid://shop/ProductVariant/${size}`, title: size, availability: { available: true }, options: [{ name: "Size", label: size }] }] : [];
    return result(id, { ucp: { status: "success" }, product: { id: "gid://shop/Product/1", title: "Tree shoe", options: [{ name: "Size", values }], selected: [{ name: "Size", label: size }], variants }, messages: [] });
  };
  // General access: Shopify has the person finish on the shop's page.
  const checkout = ({ id }: Rpc) =>
    result(id, { ...CHECKOUT, status: "requires_escalation", line_items: [{ id: "li_1", item: { id: "gid://shop/ProductVariant/10", title: "Tree shoe" }, quantity: 1 }], messages: [{ type: "error", severity: "requires_buyer_input" }] });
  const picks = ["8", "10"];
  const asked: ProductChoice[] = [];
  const t = setup({
    items: [{ product_id: "gid://shop/Product/1", quantity: 1 }],
    answers: { get_product: [product, product, product], create_checkout: [checkout], get_checkout: [checkout, checkout, checkout, checkout] },
    person: { chooseVariant: async (choice) => { asked.push(choice); return { Size: picks.shift() as string }; } },
  });
  assert.equal((await t.run()).status, "handed_off");
  assert.deepEqual(asked.map((choice) => choice.problem), [undefined, "Out of stock: 8."]);
  assert.deepEqual(asked[1].options[0].values[0], { label: "8", available: false });
  assert.deepEqual(t.sent("get_product")[2].params.arguments.catalog, { id: "gid://shop/Product/1", selected: [{ name: "Size", label: "10" }], preferences: ["Size"] });
  assert.deepEqual([t.sheets.length, t.sheets[0].lines[0].label, t.sheets[0].finishesOn, t.opened], [1, "1 x Tree shoe · Size: 10", "solaris.myshop.example", [PAGE]]);
  assert.doesNotMatch(JSON.stringify(t.calls), /Alder|94107|relay/, "no personal details are sent, because the shop's page asks for them");
});
