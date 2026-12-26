import assert from "node:assert/strict";
import runner from "node:test";
import { generateEd25519Keypair, signTask, TASK_MEDIA_TYPE } from "@universaltrigger/core";
import type { Task } from "@universaltrigger/core";
import { mockPayHandler, renderSheet, runTask } from "../src/index.ts";
import type { ClientOptions, PaymentHandler, PaymentInstrument, PaymentRequest, Person, Sheet } from "../src/index.ts";
import { overMcp, TRANSPORTS } from "./over-mcp.ts";

const ORIGIN = "https://solaris.example";
const PAGE = "https://pay.solaris.example/chk_1";
const { publicJwk, privateKey } = generateEd25519Keypair("k1");
const now = Math.floor(Date.now() / 1000);
const code = (expected: string) => (err: { code?: string }) => {
  assert.equal(err.code, expected);
  return true;
};

const task: Task = {
  universaltrigger: "0.1",
  id: "tsk_shop_1",
  issuer: ORIGIN,
  issuer_name: "Solaris Running",
  issued_at: now,
  expires_at: now + 300,
  type: "shop",
  title: "Order shoes",
  asks: [],
  action: { type: "ucp", items: [{ id: "shoe", quantity: 1 }] },
  result_to: ["person"],
  web_url: `${ORIGIN}/ad`,
};

interface Call {
  method: string;
  path: string;
  body: any;
  key: string | null;
}
type Answer = Record<string, unknown> | Response | Error;

/** A shop whose checkout changes as each step says. Steps run in order; the last answer is also what a GET returns. */
function shop(steps: { create?: object; put?: (object | Response)[]; complete?: Answer[]; get?: Answer[]; onPage?: object }) {
  const calls: Call[] = [];
  const puts = [...(steps.put ?? [{}])];
  const completes = [...(steps.complete ?? [ORDER])];
  const gets = [...(steps.get ?? [])];
  let state: Record<string, unknown> = {
    ucp: {
      capabilities: { "dev.ucp.shopping.checkout": [], "dev.ucp.shopping.fulfillment": [] },
      payment_handlers: { "com.example.other": [{ id: "o1" }], "com.example.wallet": [{ id: "w1", config: { key: "pk" } }] },
    },
    id: "chk_1",
    status: "incomplete",
    currency: "USD",
    line_items: [{ id: "li_1", item: { id: "shoe", title: "Trail shoe" }, quantity: 1 }],
    ...money(16095),
    links: [],
    continue_url: PAGE,
    ...steps.create,
  };
  const reply = (answer: Answer) => {
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer;
    state = { ...state, ...answer };
    return Response.json(state);
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/universaltrigger.json")) return Response.json({ universaltrigger: "0.1", issuer: ORIGIN, keys: [publicJwk] });
    if (url.endsWith("/.well-known/ucp")) {
      return Response.json({ ucp: {
        services: { "dev.ucp.shopping": [{ transport: "rest", endpoint: `${ORIGIN}/ucp` }] },
        capabilities: { "dev.ucp.shopping.checkout": [{}] },
      } });
    }
    if (!url.startsWith(`${ORIGIN}/ucp/checkout-sessions`)) {
      return new Response(signTask(task, privateKey, "k1"), { headers: { "Content-Type": TASK_MEDIA_TYPE } });
    }
    const path = url.slice(`${ORIGIN}/ucp/checkout-sessions`.length).replace("/chk_1", "");
    const method = init.method as string;
    calls.push({ method, path, body: init.body ? JSON.parse(init.body as string) : undefined, key: new Headers(init.headers).get("Idempotency-Key") });
    if (method === "PUT") {
      const next = puts.shift() ?? {};
      return reply(next instanceof Response ? next : { status: "ready_for_complete", ...next });
    }
    if (path === "/complete") return reply(completes.shift() ?? new Response("", { status: 500 }));
    if (path === "/cancel") return reply({ status: "canceled" });
    return reply(method === "GET" ? (gets.shift() ?? {}) : {});
  }) as unknown as typeof fetch;
  const finishPage = () => { state = { ...state, ...steps.onPage }; };
  return { fetchImpl, calls, finishPage, sent: (path: string) => calls.filter((call) => call.path === path) };
}

const money = (total: number, delivery = "Delivery") => ({
  totals: [
    { type: "subtotal", amount: 14800 },
    { type: "fulfillment", display_text: delivery, amount: 0 },
    { type: "tax", amount: total - 14800 },
    { type: "total", amount: total },
  ],
});
const ORDER = { status: "completed", order: { id: "SR-1", permalink_url: `${ORIGIN}/orders/1` } };

let transport: (typeof TRANSPORTS)[number] = "REST";
/** Runs a test once for each way of talking to the shop. */
function test(name: string, run: () => Promise<void>) {
  for (const each of TRANSPORTS) {
    runner(`${name} (${each})`, async () => {
      transport = each;
      await run().finally(() => { transport = "REST"; });
    });
  }
}

function setup(steps: Parameters<typeof shop>[0], extra: { person?: Partial<Person>; pay?: PaymentHandler["pay"]; opts?: Partial<ClientOptions>; answers?: boolean[] } = {}) {
  const site = shop(steps);
  const sheets: Sheet[] = [];
  const opened: string[] = [];
  const payments: PaymentRequest[] = [];
  const answers = [...(extra.answers ?? [])];
  const person: Person = {
    details: { full_name: "Alex Q Rivera", email: "alex@relay.example", phone: "+1 555 010 0134" },
    address: { street_address: "12 Alder Street", address_locality: "San Francisco", address_region: "CA", postal_code: "94107", address_country: "US" },
    knownIssuers: new Set(),
    approve: async (sheet) => {
      sheets.push(sheet);
      return { approved: answers.shift() ?? true };
    },
    openUrl: async (url) => {
      opened.push(url);
      site.finishPage();
    },
    ...extra.person,
  };
  const wallet: PaymentHandler = {
    name: "com.example.wallet",
    label: "Test Wallet",
    pay: async (request) => {
      payments.push(request);
      return extra.pay ? extra.pay(request) : { type: "card", credential: { type: "token", token: `tok_${request.amount}` } };
    },
  };
  const opts: ClientOptions = { fetchImpl: transport === "MCP" ? overMcp(site.fetchImpl) : site.fetchImpl, ucpAgentProfile: "https://agent.example/p", pollMs: 1, pollLimit: 5, paymentHandlers: [wallet], ...extra.opts };
  return { site, sheets, opened, payments, run: () => runTask(`${ORIGIN}/ad`, person, opts) };
}

test("one approval places and pays for the order, without opening a page", async () => {
  const t = setup({});
  const outcome = await t.run();
  assert.deepEqual([outcome.status, outcome.message, outcome.reference], ["done", "Order placed for 160.95 USD.", "SR-1"]);
  assert.deepEqual([t.sheets.length, t.opened], [1, []]);
  assert.deepEqual(t.site.calls.map((call) => `${call.method} ${call.path}`), ["POST ", "PUT ", "POST /complete"]);
  const { instruments } = t.site.sent("/complete")[0].body.payment;
  assert.equal(instruments.length, 1);
  assert.match(instruments[0].id, /^pi_/);
  assert.deepEqual({ ...instruments[0], id: "" }, { type: "card", credential: { type: "token", token: "tok_16095" }, id: "", handler_id: "w1", selected: true });
  assert.deepEqual(t.payments, [{ shop: ORIGIN, checkoutId: "chk_1", amount: 16095, currency: "USD", config: { key: "pk" } }]);
  const text = renderSheet(t.sheets[0]);
  for (const part of ["Alex Q Rivera", "12 Alder Street, San Francisco, CA 94107, US", "alex@relay.example", "Test Wallet", "Approving places this order and pays for it."]) {
    assert.ok(text.includes(part), part);
  }
  assert.ok(!text.includes("You pay on"));
});

test("name, address, email and payment are sent only after approval", async () => {
  const t = setup({}, { answers: [false] });
  assert.deepEqual([(await t.run()).message, t.payments.length], ["Nothing was bought.", 0]);
  assert.deepEqual(t.site.calls.map((call) => call.method + call.path), ["POST", "POST/cancel"]);
  assert.doesNotMatch(JSON.stringify(t.site.calls), /Alex|Alder|94107|relay/);

  const yes = setup({});
  await yes.run();
  const put = yes.site.calls[1].body;
  assert.deepEqual(put.buyer, { first_name: "Alex Q", last_name: "Rivera", email: "alex@relay.example" });
  assert.equal(put.fulfillment.methods[0].destinations[0].street_address, "12 Alder Street");
  assert.doesNotMatch(JSON.stringify(yes.site.calls), /555 010/, "the phone number wasn't on the sheet");
});

test("a higher price once the address is known asks again, and a lower one doesn't", async () => {
  const up = setup({ put: [money(17000)] });
  assert.equal((await up.run()).status, "done");
  assert.deepEqual([up.sheets.map((sheet) => sheet.price?.amount), up.payments[0].amount], [[16095, 17000], 17000]);

  const no = setup({ put: [money(17000)] }, { answers: [true, false] });
  const outcome = await no.run();
  assert.deepEqual([outcome.status, no.payments.length, no.site.sent("/cancel").length], ["cancelled", 0, 1]);
  assert.match(outcome.message, /already has your order details/);

  const down = setup({ put: [money(15500)] });
  await down.run();
  assert.deepEqual([down.sheets.length, down.payments[0].amount], [1, 15500]);
});

test("a price rise during completion asks again and gets a new token and key", async () => {
  const t = setup({ complete: [{ status: "ready_for_complete", ...money(18000) }, ORDER] });
  assert.equal((await t.run()).status, "done");
  assert.deepEqual([t.sheets.length, t.payments.map((payment) => payment.amount)], [2, [16095, 18000]]);
  const [first, second] = t.site.sent("/complete");
  assert.notEqual(first.key, second.key);
});

test("without a shared payment method or the needed details, the person pays on the shop's page", async () => {
  const onPage = ORDER;
  const cases: [string, ReturnType<typeof setup>][] = [
    ["shop offers no match", setup({ create: { ucp: { payment_handlers: { "com.example.other": [{ id: "o1" }] } } }, onPage })],
    ["app has no way to pay", setup({ onPage }, { opts: { paymentHandlers: [] } })],
    ["no saved address", setup({ onPage }, { person: { address: undefined } })],
    ["no saved email", setup({ onPage }, { person: { details: { full_name: "Alex" } } })],
    ["shop needs the person", setup({ create: { status: "requires_escalation" }, onPage })],
    ["pickup only", setup({ create: { fulfillment: { methods: [{ id: "m", type: "pickup", line_item_ids: ["li_1"] }] } }, onPage })],
  ];
  for (const [name, t] of cases) {
    const outcome = await t.run();
    assert.deepEqual([outcome.status, t.opened, t.payments.length, t.site.sent("/complete").length], ["done", [PAGE], 0, 0], name);
    assert.equal(t.sheets[0].finishesOn, "pay.solaris.example", name);
    assert.doesNotMatch(JSON.stringify(t.site.calls), /Alder|relay/, name);
  }
});

test("a bank check opens the shop's page, then the order finishes", async () => {
  const check = { status: "requires_escalation", continue_url: PAGE };
  const finished = setup({ complete: [check], onPage: ORDER });
  assert.deepEqual([(await finished.run()).status, finished.opened, finished.sheets.map((sheet) => sheet.opensPage?.url)], ["done", [PAGE], [undefined, PAGE]]);

  // Some shops go back to waiting for payment after the check.
  const again = setup({ complete: [check, ORDER], onPage: { status: "ready_for_complete" } });
  assert.deepEqual([(await again.run()).status, again.site.sent("/complete").length, again.sheets.length], ["done", 2, 2]);
});

test("a lost answer never causes a second order", async () => {
  const lost = new TypeError("socket closed");
  const placed = setup({ complete: [lost], get: [ORDER] });
  assert.deepEqual([(await placed.run()).status, placed.site.sent("/complete").length], ["done", 1]);

  const notPlaced = setup({ complete: [lost, ORDER] });
  assert.equal((await notPlaced.run()).status, "done");
  const [first, second] = notPlaced.site.sent("/complete");
  assert.deepEqual([first.key, first.body], [second.key, second.body], "the repeat must be identical");

  const silent = setup({ complete: [lost, new Response("", { status: 503 })] });
  const outcome = await silent.run();
  assert.equal(outcome.status, "unknown");
  assert.match(outcome.message, /before trying again/);
});

test("while an order may be going through, the person is never sent to pay again", async () => {
  const lost = new TypeError("socket closed");
  const busy = () => new Response("", { status: 409 });
  const cases: [string, Parameters<typeof shop>[0], string, number][] = [
    ["lost, then busy, never settles", { complete: [lost, busy()] }, "unknown", 2],
    ["busy at once, never settles", { complete: [busy(), busy()] }, "unknown", 2],
    ["busy, then the order appears", { complete: [busy()], get: [{}, ORDER] }, "done", 1],
    ["lost, busy, then the order appears", { complete: [lost, busy()], get: [{}, {}, {}, {}, ORDER] }, "done", 2],
    ["lost, then refused", { complete: [lost, new Response("", { status: 400 })] }, "unknown", 2],
  ];
  for (const [name, steps, status, sent] of cases) {
    const t = setup(steps);
    assert.deepEqual([(await t.run()).status, t.opened, t.site.sent("/complete").length, t.payments.length], [status, [], sent, 1], name);
  }
});

test("a shop that fails before approval leads to its page, and one that refuses the details is reported", async () => {
  const title = (text: string) => ({ line_items: [{ id: "li_1", item: { id: "shoe", title: text }, quantity: 1 }] });
  for (const create of [title("Shoe\u202e"), title("x".repeat(301)), { totals: [] }]) {
    const t = setup({ create });
    assert.deepEqual([(await t.run()).status, t.opened, t.site.calls.length], ["handed_off", [`${ORIGIN}/ad`], 1]);
  }
  const bundle = { line_items: [...title("Kit \u2764\ufe0f").line_items, { id: "li_2", parent_id: "li_1", item: { id: "sock", title: "Socks" }, quantity: 2 }] };
  const kit = setup({ create: bundle });
  assert.equal((await kit.run()).status, "done");
  assert.deepEqual(kit.sheets[0].lines.slice(0, 2).map((line) => line.label), ["1 x Kit \u2764\ufe0f", "Includes 2 x Socks"]);

  const refused = setup({ put: [new Response("", { status: 422 })] });
  const outcome = await refused.run();
  assert.deepEqual([outcome.status, refused.payments.length], ["failed", 0]);
  assert.match(outcome.message, /may already have them/);
});

test("a shop that takes time to process is waited for, then reported as unconfirmed", async () => {
  const slow = setup({ complete: [{ status: "complete_in_progress" }], get: [{}, ORDER] });
  assert.equal((await slow.run()).status, "done");
  const stuck = setup({ complete: [{ status: "complete_in_progress" }] });
  assert.deepEqual([(await stuck.run()).status, stuck.site.sent("/complete").length], ["unknown", 1]);
});

test("a declined card, a refused wallet and an unreachable provider", async () => {
  const declined = setup({ complete: [{ status: "ready_for_complete" }], onPage: ORDER });
  assert.deepEqual([(await declined.run()).status, declined.opened, declined.sheets[1].opensPage?.url], ["done", [PAGE], PAGE]);
  const refused = setup({ complete: [new Response("", { status: 400 })], onPage: ORDER });
  assert.deepEqual([(await refused.run()).status, refused.opened, refused.site.sent("/complete").length], ["done", [PAGE], 1]);
  const wallet = setup({}, { pay: async () => undefined });
  const outcome = await wallet.run();
  assert.deepEqual([outcome.status, wallet.site.sent("/complete").length], ["cancelled", 0]);
  assert.match(outcome.message, /shop already has your order details/);
  const offline = setup({ onPage: ORDER }, { pay: async () => { throw new TypeError("offline"); } });
  assert.deepEqual([(await offline.run()).status, offline.opened], ["done", [PAGE]]);
});

test("no page opens unless the person has seen its address and agreed", async () => {
  const evil = "https://bank-login.example/verify";
  const cases: [string, Parameters<typeof shop>[0], PaymentHandler["pay"] | undefined][] = [
    ["bank check", { complete: [{ status: "requires_escalation", continue_url: evil }] }, undefined],
    ["declined card", { complete: [{ status: "ready_for_complete", continue_url: evil }] }, undefined],
    ["provider offline", { put: [{ continue_url: evil }] }, async () => { throw new TypeError("offline"); }],
  ];
  for (const [name, steps, pay] of cases) {
    const t = setup(steps, { answers: [true, false], ...(pay ? { pay } : {}) });
    const outcome = await t.run();
    assert.deepEqual([t.opened, t.sheets.length, t.sheets[1].opensPage?.url], [[], 2, evil], name);
    assert.ok(["cancelled", "unknown"].includes(outcome.status), name);
    if (outcome.status === "cancelled") assert.match(outcome.message, /already has your order details/, name);
  }
});

test("errors after the shop has the details say so", async () => {
  const t = setup({ put: [{ totals: [] }] });
  await assert.rejects(t.run(), /already has the details you approved/);
  const odd = await setup({ complete: [{ status: "ready_for_complete", totals: [] }] }).run();
  assert.equal(odd.status, "unknown", "payment was sent, and the answer makes no sense");
});

test("a card number is never sent to a shop", async () => {
  const bad: PaymentInstrument["credential"][] = [{ type: "card", number: "4111111111111111" }, { type: "pan", number: "4111111111111111" }];
  for (const credential of bad) {
    const t = setup({}, { pay: async () => ({ type: "card", credential }) });
    await assert.rejects(t.run(), code("ERR_CARD_NUMBER"));
    assert.equal(t.site.sent("/complete").length, 0);
  }
});

test("an order that exists is always reported, even if the confirmation looks wrong", async () => {
  const more = await setup({ complete: [{ ...ORDER, ...money(19900) }] }).run();
  assert.deepEqual([more.status, more.reference], ["done", "SR-1"]);
  assert.match(more.message, /199\.00 USD, not the 160\.95 USD you approved/);
  const odd = await setup({ complete: [{ ...ORDER, line_items: [] }] }).run();
  assert.equal(odd.status, "done");
  assert.match(odd.message, /doesn't match what you approved/);
});

test("the cheapest delivery is chosen when the shop leaves it open, and a cost for it asks again", async () => {
  const option = (id: string, amount: number) => ({ id, title: id, totals: [{ type: "total", amount }] });
  const method = {
    id: "ship",
    type: "shipping",
    line_item_ids: ["li_1"],
    destinations: [{ id: "d1", type: "shipping_address" }],
    groups: [{ id: "g1", line_item_ids: ["li_1"], options: [option("express", 1500), option("standard", 500)] }],
  };
  const t = setup({ put: [{ status: "incomplete", fulfillment: { methods: [method] } }, money(16595, "Standard")] });
  assert.equal((await t.run()).status, "done");
  const second = t.site.calls[2].body.fulfillment.methods[0];
  assert.deepEqual([second.selected_destination_id, second.groups], ["d1", [{ id: "g1", selected_option_id: "standard" }]]);
  assert.equal(t.sheets.length, 2);
});

runner("Mock Pay refuses to talk to anything but this computer", () => {
  assert.throws(() => mockPayHandler("https://pay.example"), code("ERR_MOCK_PAY"));
});
