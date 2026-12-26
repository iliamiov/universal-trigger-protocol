import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateEd25519Keypair, RESULT_MEDIA_TYPE, signResult, signTask, TASK_MEDIA_TYPE } from "@universaltrigger/core";
import type { Cost, Submission, Task, UcpItem } from "@universaltrigger/core";
import { matchOptions, needsNewApproval, renderSheet, runTask } from "../src/index.ts";
import type { ClientOptions, Person, ProductChoice, Sheet } from "../src/index.ts";
import { overMcp, TRANSPORTS } from "./over-mcp.ts";

const ORIGIN = "https://voltgrid.example";
const { publicJwk, privateKey } = generateEd25519Keypair("k1");
const now = Math.floor(Date.now() / 1000);
const code = (expected: string) => (err: { code?: string }) => {
  assert.equal(err.code, expected);
  return true;
};

const price = (amount: number, extra = {}): Cost => ({ kind: "up_to", amount, currency: "USD", paid_with: "Card on file", ...extra });
const task = (extra: Partial<Task> = {}): Task => ({
  universaltrigger: "0.1",
  id: "tsk_charge_1",
  issuer: ORIGIN,
  issuer_name: "VoltGrid",
  issued_at: now,
  expires_at: now + 300,
  type: "charge", title: "Start charging",
  place: "Stall 6",
  asks: [
    { field: "loyalty_number", label: "Account", reason: "To charge the card on file", required: true },
    { field: "phone", label: "Phone", reason: "For a text when done", required: false },
  ],
  cost: price(3500),
  action: { type: "submit", url: `${ORIGIN}/start` },
  result_to: ["person"],
  web_url: `${ORIGIN}/6`,
  ...extra,
});

/** A site that replaces the task with each of `changes` in turn, then finishes. */
function site(first: Task, changes: Task[] = []) {
  const posts: { submission: Submission; key: string | null }[] = [];
  const queue = [...changes];
  let current = first;
  let dropNext = 0;
  const sign = (value: Task) => signTask(value, privateKey, "k1");
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url === `${ORIGIN}/.well-known/universaltrigger.json`) return Response.json({ universaltrigger: "0.1", issuer: ORIGIN, keys: [publicJwk] });
    if (init.method !== "POST") return new Response(sign(first), { headers: { "Content-Type": TASK_MEDIA_TYPE } });
    posts.push({ submission: JSON.parse(init.body as string), key: new Headers(init.headers).get("Idempotency-Key") });
    if (dropNext > 0) {
      dropNext -= 1;
      throw new TypeError("socket closed");
    }
    const next = queue.shift();
    if (next) {
      current = next;
      return new Response(sign(next), { status: 409, headers: { "Content-Type": TASK_MEDIA_TYPE } });
    }
    const result = { universaltrigger: "0.1", issuer: ORIGIN, task_id: current.id, status: "done", message: "Charging.", finished_at: now } as const;
    return new Response(signResult(result, privateKey, "k1"), { headers: { "Content-Type": RESULT_MEDIA_TYPE } });
  }) as unknown as typeof fetch;
  return { fetchImpl, posts, drop: (count: number) => { dropNext = count; } };
}

function person(extra: Partial<Person> = {}) {
  const sheets: Sheet[] = [];
  const opened: string[] = [];
  const value: Person = {
    details: { loyalty_number: "VG-1", phone: "+1 555 010 0134" },
    knownIssuers: new Set(),
    approve: async (sheet) => {
      sheets.push(sheet);
      return { approved: true };
    },
    openUrl: async (url) => void opened.push(url),
    ...extra,
  };
  return { value, sheets, opened };
}

test("shares required details only, unless the person adds optional ones", async () => {
  const a = site(task());
  const quiet = person();
  assert.equal((await runTask(`${ORIGIN}/6`, quiet.value, a)).status, "done");
  assert.deepEqual(a.posts[0].submission.values, { loyalty_number: "VG-1" });
  assert.equal(quiet.sheets[0].firstTime, true);
  assert.equal(quiet.sheets[0].optional[0].field, "phone");

  const b = site(task());
  await runTask(`${ORIGIN}/6`, person({ approve: async () => ({ approved: true, optional: ["phone"] }) }).value, b);
  assert.deepEqual(Object.keys(b.posts[0].submission.values).sort(), ["loyalty_number", "phone"]);
});

test("cancelling sends no personal details", async () => {
  const s = site(task());
  const outcome = await runTask(`${ORIGIN}/6`, person({ approve: async () => ({ approved: false }) }).value, s);
  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(s.posts.map((post) => [post.submission.decision, post.submission.values]), [["cancel", {}]]);
});

test("asks again when the price goes up, not when it goes down", async () => {
  const up = person();
  const upSite = site(task(), [task({ id: "tsk_charge_2", cost: price(4500) })]);
  assert.equal((await runTask(`${ORIGIN}/6`, up.value, upSite)).status, "done");
  assert.deepEqual(up.sheets.map((sheet) => sheet.price?.amount), [3500, 4500]);
  assert.notEqual(upSite.posts[0].key, upSite.posts[1].key);

  const down = person();
  await runTask(`${ORIGIN}/6`, down.value, site(task(), [task({ id: "tsk_charge_2", cost: price(3000) })]));
  assert.equal(down.sheets.length, 1);
});

test("a declined price rise stops the task, and says the details were already shared", async () => {
  let asked = 0;
  const s = site(task(), [task({ id: "tsk_charge_2", cost: price(9900) })]);
  const outcome = await runTask(`${ORIGIN}/6`, person({ approve: async () => ({ approved: ++asked === 1 }) }).value, s);
  assert.equal(outcome.status, "cancelled");
  assert.match(outcome.message, /VoltGrid already has the details/);
  assert.equal(s.posts.at(-1)?.submission.decision, "cancel");
});

test("asks again when a cheaper offer changes something else", async () => {
  const p = person();
  const extra = task({ id: "tsk_charge_2", cost: price(3000) });
  extra.asks = [...extra.asks, { field: "email", label: "Email", reason: "For offers", required: true }];
  p.value.details.email = "a@b.example";
  await runTask(`${ORIGIN}/6`, p.value, site(task(), [extra]));
  assert.equal(p.sheets.length, 2);
  const sheet = p.sheets[0];
  const change = (next: object) => needsNewApproval(sheet, { ...sheet, price: { ...sheet.price!, ...next } });
  assert.equal(change({ currency: "EUR" }), true);
  assert.equal(change({ paidWith: "Another card" }), true);
  assert.equal(change({}), false);
});

test("refuses a swapped task and endless changes", async () => {
  const swapped = task({ id: "tsk_charge_2", type: "shop", title: "Buy a mug" });
  await assert.rejects(runTask(`${ORIGIN}/6`, person().value, site(task(), [swapped])), code("ERR_TASK_CHANGED"));
  const rises = [1, 2, 3].map((n) => task({ id: `tsk_charge_${n}x`, cost: price(3500 + n) }));
  await assert.rejects(runTask(`${ORIGIN}/6`, person().value, site(task(), rises)), code("ERR_TOO_MANY_CHANGES"));
});

test("retries a dropped connection with the same key, then says it isn't sure", async () => {
  const once = site(task());
  once.drop(1);
  assert.equal((await runTask(`${ORIGIN}/6`, person().value, once)).status, "done");
  assert.equal(once.posts[0].key, once.posts[1].key);
  const dead = site(task());
  dead.drop(2);
  assert.equal((await runTask(`${ORIGIN}/6`, person().value, dead)).status, "unknown");
});

test("optional details show their value, and missing ones are asked for only when chosen", async () => {
  const note = { field: "custom:note", label: "Note", reason: "For the attendant", required: false };
  const withNote = task({ asks: [...task().asks, note] });
  const run = async (optional: string[], next: Task[] = [], answer: string | undefined = "Blue car") => {
    const asked: string[] = [];
    const sheets: Sheet[] = [];
    const s = site(withNote, next);
    const p = person({
      approve: async (sheet) => { sheets.push(structuredClone(sheet)); return { approved: true, optional }; },
      fill: async (ask) => { asked.push(ask.field); return answer; },
    });
    await runTask(`${ORIGIN}/6`, p.value, s);
    return { asked, sheets, values: s.posts.at(-1)!.submission.values };
  };

  const skipped = await run([]);
  assert.deepEqual(skipped.sheets[0].optional.map((item) => [item.field, item.value]), [["phone", "+1 555 010 0134"], ["custom:note", undefined]]);
  const text = renderSheet(skipped.sheets[0]);
  assert.ok(text.includes("Phone number: +1 555 010 0134") && text.includes('Their question: "Note": (asked only if you share it)'));
  assert.deepEqual([skipped.asked, skipped.values], [[], { loyalty_number: "VG-1" }]);

  const chosen = await run(["custom:note"]);
  assert.deepEqual([chosen.asked, chosen.values], [["custom:note"], { loyalty_number: "VG-1", "custom:note": "Blue car" }]);
  assert.deepEqual((await run(["custom:note"], [], "")).values, { loyalty_number: "VG-1" });

  // A price drop keeps the typed answer without asking for it, or for approval, again.
  const cheaper = await run(["custom:note"], [{ ...withNote, id: "tsk_charge_2", cost: price(3000) }]);
  assert.deepEqual([cheaper.asked.length, cheaper.sheets.length, cheaper.values["custom:note"]], [1, 1, "Blue car"]);
});

test("the command line refuses piped approval", () => {
  const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const res = spawnSync(process.execPath, [cli, "https://voltgrid.example/6"], { input: "y\n", encoding: "utf8" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /interactive terminal/);
});

test("never answers a custom question from stored details", async () => {
  const flight = { field: "custom:flight", label: "New flight", reason: "To move your seat", required: true, options: ["PA 418", "PA 422"] };
  const asked: string[] = [];
  const p = person({ details: { "custom:flight": "PA 422" }, fill: async (ask) => { asked.push(ask.field); return "PA 418"; } });
  const s = site(task({ asks: [flight], cost: { kind: "free" } }));
  await runTask(`${ORIGIN}/6`, p.value, s);
  assert.deepEqual(asked, ["custom:flight"]);
  assert.equal(s.posts[0].submission.values["custom:flight"], "PA 418");
  const wrong = person({ fill: async () => "PA 999" });
  await assert.rejects(runTask(`${ORIGIN}/6`, wrong.value, site(task({ asks: [flight] }))), code("ERR_INVALID_CHOICE"));
});

test("the sheet shows who, where, what is shared and the price limit", async () => {
  const p = person();
  await runTask(`${ORIGIN}/6`, p.value, site(task({ notice: "High voltage", screen: { session: "ses_12345678", match_code: "82" } })));
  const text = renderSheet(p.sheets[0]);
  for (const part of ["VoltGrid", "voltgrid.example · Domain confirmed", "First time", "Stall 6", "High voltage", "82", "To charge the card on file", "Not shared unless", "UP TO", "35.00 USD"]) {
    assert.ok(text.includes(part), `sheet is missing "${part}"`);
  }
});

// Shopping through UCP

interface CatalogRequest {
  id: string;
  selected?: { name: string; label: string }[];
  preferences?: string[];
}

let transport: (typeof TRANSPORTS)[number] = "REST";
/** Runs a shopping test once for each way of talking to the shop. */
function shopTest(name: string, run: () => Promise<void>) {
  for (const each of TRANSPORTS) {
    test(`${name} (${each})`, async () => {
      transport = each;
      await run().finally(() => { transport = "REST"; });
    });
  }
}

function ucpSite(totals: { amount: number; tax?: number; quantity?: number; currency?: string; title?: string; fee?: string; status?: string; noPage?: boolean; id?: string }[], profile = true, shop: { items?: UcpItem[]; catalog?: (body: CatalogRequest) => unknown } = {}) {
  let bought = "shoe";
  const catalogCalls: CatalogRequest[] = [];
  const calls: { url: string; body?: { context?: unknown }; agent: string | null }[] = [];
  let step = 0;
  const shopTask = task({
    type: "shop", title: "Order shoes",
    asks: [],
    cost: undefined,
    action: { type: "ucp", items: shop.items ?? [{ id: "shoe", quantity: 1 }] },
  });
  delete shopTask.cost;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/universaltrigger.json")) return Response.json({ universaltrigger: "0.1", issuer: ORIGIN, keys: [publicJwk] });
    if (url.endsWith("/.well-known/ucp")) {
      if (!profile) return new Response("", { status: 404 });
      return Response.json({ ucp: {
        version: "2026-08-25",
        services: { "dev.ucp.shopping": [{ transport: "rest", endpoint: "https://api.voltgrid.example/ucp/" }] },
        capabilities: {
          "dev.ucp.shopping.checkout": [{ version: "2026-08-25" }],
          ...(shop.catalog ? { "dev.ucp.shopping.catalog.lookup": [{ version: "2026-08-25" }] } : {}),
        },
      } });
    }
    if (url === "https://api.voltgrid.example/ucp/catalog/product") {
      const body = JSON.parse(init.body as string);
      catalogCalls.push(body);
      const answer = shop.catalog?.(body);
      return answer instanceof Response ? answer : Response.json({ ucp: { version: "2026-08-25" }, ...(answer ? { product: answer } : {}) });
    }
    if (url.startsWith("https://api.voltgrid.example/ucp/checkout-sessions")) {
      calls.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined, agent: new Headers(init.headers).get("UCP-Agent") });
      if (init.body) bought = JSON.parse(init.body as string).line_items[0].item.id;
      const last = step >= totals.length;
      const { amount, tax = 0, quantity = 1, currency = "USD", title = "Trail shoe", fee, status = "requires_escalation", noPage, id } = totals[Math.min(step, totals.length - 1)];
      step += 1;
      return Response.json({
        id: "chk_1",
        status: last ? "completed" : status,
        currency,
        line_items: [{ id: "li", item: { id: id ?? bought, title, price: amount - tax }, quantity }],
        totals: [{ type: "subtotal", amount: 14000 }, { type: "tax", amount: amount - 14000, ...(fee ? { display_text: fee } : {}) }, { type: "total", amount }],
        links: [],
        ...(noPage ? {} : { continue_url: "https://checkout.voltgrid.example/chk_1" }),
        ...(last ? { order: { id: "SR-1", permalink_url: "https://voltgrid.example/orders/1" } } : {}),
      });
    }
    return new Response(signTask(shopTask, privateKey, "k1"), { headers: { "Content-Type": TASK_MEDIA_TYPE } });
  }) as unknown as typeof fetch;
  const opts: ClientOptions = { fetchImpl: transport === "MCP" ? overMcp(fetchImpl) : fetchImpl, ucpAgentProfile: "https://agent.example/profile", pollMs: 1 };
  return { opts, calls, catalogCalls };
}

shopTest("UCP: the price comes from the shop's checkout, and payment happens there", async () => {
  const s = ucpSite([{ amount: 15120 }, { amount: 15120 }]);
  const p = person();
  const outcome = await runTask(`${ORIGIN}/6`, p.value, s.opts);
  assert.equal(outcome.status, "done");
  assert.equal(outcome.reference, "SR-1");
  assert.equal(p.sheets.length, 1);
  assert.equal(p.sheets[0].price?.text, "151.20 USD");
  assert.equal(p.sheets[0].finishesOn, "checkout.voltgrid.example");
  assert.deepEqual(p.opened, ["https://checkout.voltgrid.example/chk_1"]);
  assert.equal(s.calls[0].agent, 'profile="https://agent.example/profile"');
});

shopTest("UCP: a price rise after approval asks again, and a drop doesn't", async () => {
  const up = person();
  await runTask(`${ORIGIN}/6`, up.value, ucpSite([{ amount: 15120 }, { amount: 16000 }, { amount: 16000 }]).opts);
  assert.deepEqual(up.sheets.map((sheet) => sheet.price?.amount), [15120, 16000]);
  const down = person();
  await runTask(`${ORIGIN}/6`, down.value, ucpSite([{ amount: 15120 }, { amount: 15000 }]).opts);
  assert.equal(down.sheets.length, 1);
});

shopTest("UCP: a renamed item or line asks again, even at the same or a lower price", async () => {
  for (const next of [{ amount: 15120, title: "Used shoe" }, { amount: 15000, title: "Used shoe" }, { amount: 15000, fee: "Service fee" }]) {
    const p = person();
    await runTask(`${ORIGIN}/6`, p.value, ucpSite([{ amount: 15120 }, next, next]).opts);
    assert.equal(p.sheets.length, 2, JSON.stringify(next));
  }
});

shopTest("UCP: a checkout that is cancelled or loses its payment page after approval stops cleanly", async () => {
  const gone = person();
  const outcome = await runTask(`${ORIGIN}/6`, gone.value, ucpSite([{ amount: 15120 }, { amount: 15120, status: "canceled", noPage: true }, { amount: 15120 }]).opts);
  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(gone.opened, []);
  const stuck = person();
  await assert.rejects(runTask(`${ORIGIN}/6`, stuck.value, ucpSite([{ amount: 15120 }, { amount: 15120, noPage: true }, { amount: 15120 }]).opts), code("ERR_UCP"));
  assert.deepEqual(stuck.opened, []);
});

shopTest("UCP: different items are never offered for approval, and the shop's page opens instead", async () => {
  const p = person();
  assert.equal((await runTask(`${ORIGIN}/6`, p.value, ucpSite([{ amount: 15120, quantity: 2 }]).opts)).status, "handed_off");
  assert.deepEqual([p.sheets.length, p.sheets[0].price, p.sheets[0].opensPage?.url], [1, undefined, `${ORIGIN}/6`]);
});

shopTest("UCP: the ZIP code is sent only with permission", async () => {
  const details = { postal_code: "94107" };
  const no = ucpSite([{ amount: 15120 }, { amount: 15120 }]);
  await runTask(`${ORIGIN}/6`, person({ details }).value, no.opts);
  assert.equal(no.calls[0].body?.context, undefined);
  const yes = ucpSite([{ amount: 15120 }, { amount: 15120 }]);
  await runTask(`${ORIGIN}/6`, person({ details, mayShareZip: async () => true }).value, yes.opts);
  assert.deepEqual(yes.calls[0].body?.context, { postal_code: "94107" });
});

shopTest("UCP: without a usable checkout, the shop's web page opens", async () => {
  const p = person();
  const outcome = await runTask(`${ORIGIN}/6`, p.value, ucpSite([], false).opts);
  assert.equal(outcome.status, "handed_off");
  assert.deepEqual(p.opened, [`${ORIGIN}/6`]);
});

// Choosing a variant through the UCP catalog

const PAID = [{ amount: 15120 }, { amount: 15120 }];
const SHOE: UcpItem[] = [{ product_id: "shoe-any", quantity: 1 }];

/** A catalog that behaves as UCP describes. `stock` maps "Size/Color" to whether it can be bought. */
function catalog(stock: Record<string, boolean>, names = ["Size", "Color"]) {
  const variants = Object.entries(stock).map(([key, available]) => ({ key, labels: key.split("/"), available }));
  return ({ selected = [], preferences = [] }: CatalogRequest) => {
    let used = selected.length > 0 ? [...selected] : names.map((name, i) => ({ name, label: variants[0].labels[i] }));
    const matching = (picks: typeof used) => variants.filter((v) => picks.every((p) => v.labels[names.indexOf(p.name)] === p.label));
    for (const name of [...preferences].reverse()) if (matching(used).length === 0) used = used.filter((p) => p.name !== name);
    return {
      id: "shoe-any",
      title: "Trail shoe",
      selected: used,
      options: names.map((name, i) => ({
        name,
        values: [...new Set(variants.map((v) => v.labels[i]))].map((label) => {
          const found = matching([...used.filter((p) => p.name !== name), { name, label }]);
          return { label, available: found.some((v) => v.available), exists: found.length > 0 };
        }),
      })),
      variants: matching(used).map((v) => ({
        id: `shoe-${v.key}`,
        title: v.key,
        availability: { available: v.available },
        options: names.map((name, i) => ({ name, label: v.labels[i] })),
      })),
    };
  };
}

/** A person who answers each question from `answers` in turn, and records what they were asked. */
function chooser(answers: (Record<string, string> | undefined)[]) {
  const asked: ProductChoice[] = [];
  const queue = [...answers];
  const p = person({ chooseVariant: async (product) => { asked.push(product); return queue.shift(); } });
  return { ...p, asked };
}
const flags = (product: ProductChoice, name: string) =>
  Object.fromEntries(product.options.find((option) => option.name === name)!.values.map((value) => [value.label, value.available]));

shopTest("UCP catalog: a product is narrowed to one variant, which is what gets bought and shown", async () => {
  const s = ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "9/Moss": true, "10/Slate": true, "10/Moss": true }) });
  const p = chooser([{ Size: "10" }, { Color: "Moss" }]);
  assert.equal((await runTask(`${ORIGIN}/6`, p.value, s.opts)).status, "done");
  assert.deepEqual(s.calls[0].body, { line_items: [{ item: { id: "shoe-10/Moss" }, quantity: 1 }] });
  assert.equal(p.sheets[0].lines[0].label, "1 x Trail shoe · Size: 10 · Color: Moss");
  assert.ok(renderSheet(p.sheets[0]).includes("Size: 10 · Color: Moss"));
  assert.deepEqual(s.catalogCalls.map((call) => call.selected?.length ?? 0), [0, 1, 2]);
  assert.deepEqual(Object.keys(s.catalogCalls[2]).sort(), ["id", "preferences", "selected"], "nothing else about the person is sent");
});

shopTest("UCP catalog: works for any option names, and all at once", async () => {
  const beans = catalog({ "Whole bean/1 kg/Dark": true, "Espresso/1 kg/Dark": true, "Espresso/250 g/Light": true }, ["Grind", "Weight", "Roast"]);
  const s = ucpSite(PAID, true, { items: SHOE, catalog: beans });
  const p = chooser([{ Grind: "Espresso", Weight: "250 g", Roast: "Light" }]);
  await runTask(`${ORIGIN}/6`, p.value, s.opts);
  assert.equal(p.asked.length, 1);
  assert.equal(p.sheets[0].lines[0].label, "1 x Trail shoe · Grind: Espresso · Weight: 250 g · Roast: Light");
});

shopTest("UCP catalog: an out-of-stock variant is never bought, and the next question says why", async () => {
  const s = ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "9/Moss": true, "10/Slate": false, "10/Moss": true }) });
  const p = chooser([{ Size: "10", Color: "Slate" }, { Color: "Moss" }]);
  await runTask(`${ORIGIN}/6`, p.value, s.opts);
  assert.equal(p.asked[1].problem, "Out of stock: 10, Slate.");
  assert.deepEqual(p.asked[1].chosen, { Size: "10" });
  assert.deepEqual(flags(p.asked[1], "Color"), { Slate: false, Moss: true });
  assert.equal((s.calls[0].body as { line_items: { item: { id: string } }[] }).line_items[0].item.id, "shoe-10/Moss");

  const insists = chooser([{ Size: "10" }, { Color: "Slate" }]);
  await assert.rejects(runTask(`${ORIGIN}/6`, insists.value, ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "10/Slate": false, "10/Moss": true }) }).opts), code("ERR_INVALID_CHOICE"));
});

shopTest("UCP catalog: a flag that depends on the shop's own default selection isn't shown as out of stock", async () => {
  // The featured variant is 9/Slate, so the shop first marks 10 as unavailable, though 10/Moss can be bought.
  const s = ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "10/Slate": false, "10/Moss": true }) });
  const p = chooser([{ Size: "10" }, { Color: "Moss" }]);
  assert.equal((await runTask(`${ORIGIN}/6`, p.value, s.opts)).status, "done");
  assert.deepEqual(flags(p.asked[0], "Size"), { 9: true, 10: undefined });
});

shopTest("UCP catalog: a combination that doesn't exist is asked again, not swapped", async () => {
  const s = ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "9/Moss": true, "10/Slate": true }) });
  const p = chooser([{ Size: "10", Color: "Moss" }, { Color: "Slate" }]);
  await runTask(`${ORIGIN}/6`, p.value, s.opts);
  assert.equal(p.asked[1].problem, "Not available: 10, Moss.");
  assert.equal(p.sheets[0].lines[0].label, "1 x Trail shoe · Size: 10 · Color: Slate");
});

shopTest("UCP catalog: a size with nothing in stock sends the person back to choose another", async () => {
  const s = ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "9/Moss": true, "10/Slate": false, "10/Moss": false }) });
  const p = chooser([{ Size: "10" }, { Size: "9" }, { Color: "Moss" }]);
  await runTask(`${ORIGIN}/6`, p.value, s.opts);
  assert.equal(p.asked[1].problem, "Out of stock: 10.");
  assert.equal(flags(p.asked[1], "Size")["10"], false);
  assert.equal(p.sheets[0].lines[0].label, "1 x Trail shoe · Size: 9 · Color: Moss");
});

shopTest("UCP catalog: the shop's web page opens when a variant can't be chosen here", async () => {
  const sold = catalog({ "9/Slate": false, "10/Slate": false });
  const twins = () => ({ title: "Trail shoe", variants: [{ id: "a" }, { id: "b" }] });
  const stubborn = () => ({ title: "Trail shoe", options: [{ name: "Size", values: [{ label: "9" }] }], variants: [] });
  const cases: [string, Parameters<typeof ucpSite>[2], Partial<Person>?][] = [
    ["no catalog", { items: SHOE }],
    ["unknown product", { items: SHOE, catalog: () => null }],
    ["catalog error", { items: SHOE, catalog: () => new Response("", { status: 500 }) }],
    ["malformed product", { items: SHOE, catalog: () => ({ title: "Trail shoe", options: [{ name: "Size" }], variants: [] }) }],
    ["one variant, out of stock", { items: SHOE, catalog: () => ({ title: "Trail shoe", variants: [{ id: "a", availability: { available: false } }] }) }],
    ["everything out of stock", { items: SHOE, catalog: sold }],
    ["variants that can't be told apart", { items: SHOE, catalog: twins }],
    ["a shop that never accepts the selection", { items: SHOE, catalog: stubborn }],
    ["an app that can't choose", { items: SHOE, catalog: sold }, { chooseVariant: undefined }],
  ];
  for (const [name, shop, extra] of cases) {
    const s = ucpSite(PAID, true, shop);
    const pick = async (product: ProductChoice) => {
      const option = product.options.find((item) => !Object.hasOwn(product.chosen, item.name))!;
      return { [option.name]: option.values.find((value) => value.available !== false)!.label };
    };
    const p = person({ chooseVariant: pick, ...extra });
    const outcome = await runTask(`${ORIGIN}/6`, p.value, s.opts);
    assert.deepEqual([outcome.status, p.opened, s.calls.length, p.sheets.length], ["handed_off", [`${ORIGIN}/6`], 0, 1], name);
    assert.equal(p.sheets[0].opensPage?.url, `${ORIGIN}/6`, name);
  }
});

shopTest("UCP catalog: stopping, a single variant, and a shop that swaps the variant", async () => {
  const stock = catalog({ "9/Slate": true, "10/Slate": true });
  const stop = ucpSite(PAID, true, { items: SHOE, catalog: stock });
  assert.equal((await runTask(`${ORIGIN}/6`, chooser([undefined]).value, stop.opts)).status, "cancelled");
  assert.equal(stop.calls.length, 0);

  const only = chooser([]);
  const single = ucpSite(PAID, true, { items: SHOE, catalog: () => ({ title: "Mug", variants: [{ id: "mug-1" }] }) });
  assert.equal((await runTask(`${ORIGIN}/6`, only.value, single.opts)).status, "done");
  assert.equal(only.asked.length, 0);

  const swapped = ucpSite([{ amount: 15120, id: "shoe-9/Slate" }], true, { items: SHOE, catalog: stock });
  const p = chooser([{ Size: "10", Color: "Slate" }]);
  assert.equal((await runTask(`${ORIGIN}/6`, p.value, swapped.opts)).status, "handed_off");
  assert.deepEqual(p.sheets.map((sheet) => sheet.price), [undefined], "the swapped shoe is never shown as an order");
});

shopTest("UCP catalog: an exact id still skips the catalog", async () => {
  const s = ucpSite(PAID, true, { catalog: catalog({ "9/Slate": true }) });
  const p = chooser([]);
  assert.equal((await runTask(`${ORIGIN}/6`, p.value, s.opts)).status, "done");
  assert.deepEqual([s.catalogCalls.length, p.asked.length, p.sheets[0].lines[0].label], [0, 0, "1 x Trail shoe"]);
});

test("saved preferences match options by name, but not when out of stock or already chosen", () => {
  const product: ProductChoice = {
    shop: { name: "Shop", domain: "shop.example", firstTime: true },
    title: "Shoe",
    options: [
      { name: "Size", values: [{ label: "10" }, { label: "11", available: false }] },
      { name: "Color", values: [{ label: "Slate" }] },
    ],
    chosen: {},
  };
  assert.deepEqual(matchOptions(product, { size: "10", color: "slate", phone: "10" }), { Size: "10", Color: "Slate" });
  assert.deepEqual(matchOptions(product, { size: "11", color: "Red" }), {});
  assert.deepEqual(matchOptions({ ...product, chosen: { Size: "10" } }, { size: "10" }), {});
});

test("a shop can't name an option after a personal detail to read it", () => {
  const names = ["date_of_birth", "Date of Birth", "allergies", "E-mail", "Phone number", "ZIP", "full_name", "Name"];
  const saved = Object.fromEntries(names.map((name) => [name, "x"]));
  const options = names.map((name) => ({ name, values: [{ label: "x" }] }));
  assert.deepEqual(matchOptions({ shop: { name: "S", domain: "s.example", firstTime: true }, title: "T", options, chosen: {} }, saved), {});
});

test("whoever answers a question first learns which domain is asking", async () => {
  const seen: unknown[] = [];
  const asker = { name: "VoltGrid", domain: "voltgrid.example", firstTime: true };
  const p = person({ details: {}, fill: async (_ask, from) => { seen.push(from); return "VG-1"; } });
  await runTask(`${ORIGIN}/6`, p.value, site(task()));
  const zip = person({ details: { postal_code: "94107" }, mayShareZip: async (from) => { seen.push(from); return false; } });
  await runTask(`${ORIGIN}/6`, zip.value, ucpSite([{ amount: 15120 }, { amount: 15120 }]).opts);
  const pick = chooser([undefined]);
  await runTask(`${ORIGIN}/6`, pick.value, ucpSite(PAID, true, { items: SHOE, catalog: catalog({ "9/Slate": true, "10/Slate": true }) }).opts);
  assert.deepEqual([...seen, pick.asked[0].shop], [asker, asker, asker]);
});

/** Answers each approval with the next reply, after the task itself. */
function replies(value: Task, queue: (() => Response)[]) {
  const keys: (string | null)[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/universaltrigger.json")) return Response.json({ universaltrigger: "0.1", issuer: ORIGIN, keys: [publicJwk] });
    if (init.method !== "POST") return new Response(signTask(value, privateKey, "k1"), { headers: { "Content-Type": TASK_MEDIA_TYPE } });
    keys.push(new Headers(init.headers).get("Idempotency-Key"));
    return queue.shift()!();
  }) as unknown as typeof fetch;
  return { fetchImpl, keys };
}

test("after approval, anything but a clear answer is reported as unknown", async () => {
  const result = { universaltrigger: "0.1", issuer: ORIGIN, task_id: "tsk_charge_1", status: "done", message: "Charging.", finished_at: now } as const;
  const good = () => new Response(signResult(result, privateKey, "k1"), { headers: { "Content-Type": RESULT_MEDIA_TYPE } });
  const status = (n: number) => () => new Response("", { status: n });
  const cut = () => new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array([101])); c.error(new TypeError("terminated")); } }), { headers: { "Content-Type": RESULT_MEDIA_TYPE } });
  const forged = () => new Response("a.b.c", { headers: { "Content-Type": RESULT_MEDIA_TYPE } });
  const lost = () => { throw new TypeError("socket closed"); };
  const cases: [string, (() => Response)[], string, number][] = [
    ["server errors", [status(502), status(502)], "unknown", 2],
    ["a server error, then the answer", [status(502), good], "done", 2],
    ["replies cut off", [cut, cut], "unknown", 2],
    ["a reply cut off, then the answer", [cut, good], "done", 2],
    ["a result that doesn't verify", [forged], "unknown", 1],
    ["a page instead of a result", [() => new Response("ok")], "unknown", 1],
    ["a redirect", [status(302), status(302)], "unknown", 2],
    ["lost, then refused as already used", [lost, status(409)], "unknown", 2],
  ];
  for (const [name, queue, expected, sent] of cases) {
    const s = replies(task(), queue);
    const outcome = await runTask(`${ORIGIN}/6`, person().value, s);
    assert.deepEqual([outcome.status, s.keys.length, new Set(s.keys).size], [expected, sent, 1], name);
  }
  await assert.rejects(runTask(`${ORIGIN}/6`, person().value, replies(task(), [status(403)])), code("ERR_SUBMIT"), "a clear refusal");
});

test("opening a page needs approval too, for a task or an ordinary link", async () => {
  const web = task({ asks: [], action: { type: "web" } });
  delete web.cost;
  const yes = person();
  assert.equal((await runTask(`${ORIGIN}/6`, yes.value, site(web))).status, "handed_off");
  assert.deepEqual([yes.sheets.length, yes.opened, yes.sheets[0].domainConfirmed], [1, [`${ORIGIN}/6`], true]);
  const no = person({ approve: async () => ({ approved: false }) });
  assert.deepEqual([(await runTask(`${ORIGIN}/6`, no.value, site(web))).message, no.opened], ["Nothing was opened.", []]);

  for (const answer of [() => new Response("<h1>Menu", { headers: { "Content-Type": "text/html" } }), () => new Response("", { status: 406 })]) {
    const plain = person();
    const outcome = await runTask("https://cafe.example/menu", plain.value, { fetchImpl: (async () => answer()) as unknown as typeof fetch });
    assert.deepEqual([outcome.status, outcome.issuer, plain.opened], ["handed_off", undefined, ["https://cafe.example/menu"]]);
    const text = renderSheet(plain.sheets[0]);
    assert.ok(text.includes("cafe.example") && !text.includes("Domain confirmed"));
  }
});

test("the sheet uses the app's names for details, marks the business's own questions, and lists what isn't shared", async () => {
  const asks = [
    { field: "email", label: "Loyalty ID", reason: "For points", required: true },
    { field: "custom:color", label: "Car color", reason: "To find you", required: true },
  ];
  const p = person({ details: { email: "a@b.example", phone: "+1 555 010 0134", date_of_birth: "1990-04-17" }, fill: async () => "Blue" });
  p.value.address = { street_address: "12 Alder Street", address_locality: "SF", postal_code: "94107", address_country: "US" };
  const handler = { name: "com.example.wallet", label: "Wallet", pay: async () => undefined };
  await runTask(`${ORIGIN}/6`, p.value, { ...site(task({ asks, cost: { kind: "free" } })), paymentHandlers: [handler] });
  assert.deepEqual(p.sheets[0].shares.map(({ label, custom }) => [label, custom]), [["Email", undefined], ["Car color", true]]);
  assert.deepEqual(p.sheets[0].notShared, ["Phone number", "Home address", "Date of birth", "Payment card"]);
  const text = renderSheet(p.sheets[0]);
  for (const part of ['Their question: "Car color": Blue', "NOT shared: Phone number", "No charge", "only voltgrid.example is confirmed"]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("Loyalty ID"));
});

test("a card number typed into a business's question is never sent", async () => {
  const ask = { field: "custom:ref", label: "Reference", reason: "To find you", required: true };
  for (const typed of ["4111 1111 1111 1111", "my card is 4111-1111-1111-1111 123"]) {
    const s = site(task({ asks: [ask] }));
    await assert.rejects(runTask(`${ORIGIN}/6`, person({ fill: async () => typed }).value, s), code("ERR_CARD_NUMBER"), typed);
    assert.equal(s.posts.length, 0);
  }
  // Not a card: a wrong check digit, a phone's IMEI and a barcode.
  for (const typed of ["4111 1111 1111 1112", "353918080124567", "356938035643809", "4006381333931"]) {
    assert.equal((await runTask(`${ORIGIN}/6`, person({ fill: async () => typed }).value, site(task({ asks: [ask] })))).status, "done", typed);
  }
});

test("a link that can't be reached gives a clear error", async () => {
  const fetchImpl = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
  await assert.rejects(runTask(`${ORIGIN}/6`, person().value, { fetchImpl }), code("ERR_TASK_FETCH"));
});

test("a changed task that doesn't verify is unknown, and a refusal after sharing says who has the details", async () => {
  const forged = () => new Response("a.b.c", { status: 409, headers: { "Content-Type": TASK_MEDIA_TYPE } });
  assert.equal((await runTask(`${ORIGIN}/6`, person().value, replies(task(), [forged]))).status, "unknown");
  const refused = replies(task(), [() => new Response("", { status: 403 })]);
  await assert.rejects(runTask(`${ORIGIN}/6`, person().value, refused), /refused the request \(403\)\. VoltGrid already has the details/);
});
