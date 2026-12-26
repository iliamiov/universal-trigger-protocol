import assert from "node:assert/strict";
import test from "node:test";
import { TASK_MEDIA_TYPE } from "@universaltrigger/core";
import { matchOptions, mockPayHandler, runTask } from "@universaltrigger/cli";
import type { Person, ProductChoice, Sheet } from "@universaltrigger/cli";
import { hotel, mockPay, shop, startServer } from "@universaltrigger/demo";

const ALEX = { full_name: "Alex Rivera", booking_reference: "hv-4092", phone: "+1 555 010 0134" };
const local = { allowLocalhost: true };

function person(details: Record<string, string>, extra: Partial<Person> = {}) {
  const sheets: Sheet[] = [];
  const value: Person = {
    details,
    knownIssuers: new Set(),
    approve: async (sheet) => {
      sheets.push(sheet);
      return { approved: true };
    },
    openUrl: async () => {},
    ...extra,
  };
  return { value, sheets };
}

/** Opens the hotel's screen as a browser would and records everything its feed sends. */
async function openScreen(origin: string) {
  const html = await (await fetch(`${origin}/`)).text();
  const session = html.match(/data-session="([^"]+)"/)![1];
  const token = html.match(/data-token="([^"]+)"/)![1];
  const matchCode = html.match(/class="code">(\d+)</)![1];
  const feed = await fetch(`${origin}/screen/events?session=${session}&token=${token}`);
  let text = "";
  const reading = (async () => {
    for await (const chunk of feed.body as unknown as AsyncIterable<Uint8Array>) text += Buffer.from(chunk).toString();
  })().catch(() => {});
  const waitFor = async (state: string) => {
    for (let i = 0; i < 200 && !text.includes(`"state":"${state}"`); i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.ok(text.includes(`"state":"${state}"`), `screen never showed "${state}": ${text}`);
  };
  return { link: `${origin}/t/${session}`, session, matchCode, waitFor, text: () => text, reading };
}

test("check-in runs from scan to result, on the phone and the screen", async () => {
  const server = await startServer(0, hotel);
  try {
    const screen = await openScreen(server.origin);
    await screen.waitFor("waiting");
    const alex = person(ALEX);
    const outcome = await runTask(screen.link, alex.value, local);
    assert.equal(outcome.status, "done");
    assert.deepEqual(outcome.details?.[0], { label: "Your key", value: "At the front desk, with your ID" });
    assert.equal(alex.sheets[0].matchCode, screen.matchCode);
    await screen.waitFor("opened");
    await screen.waitFor("done");
    assert.doesNotMatch(screen.text(), /Alex|HV-4092/i, "the public screen must not show personal details");

    await assert.rejects(runTask(screen.link, alex.value, local), { code: "ERR_TASK_FETCH" });
    const again = await openScreen(server.origin);
    assert.equal((await runTask(again.link, alex.value, local)).status, "failed", "a booking checks in once");
  } finally {
    await server.close();
  }
});

test("a wrong name fails without saying why, and one phone can't end another's check-in", async () => {
  const server = await startServer(0, hotel);
  try {
    const wrong = await openScreen(server.origin);
    const outcome = await runTask(wrong.link, person({ ...ALEX, full_name: "Sam Lee" }).value, local);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.message, /front desk/);
    assert.doesNotMatch(wrong.text(), /failed/);

    const open = async (link: string) => (await fetch(link, { headers: { Accept: TASK_MEDIA_TYPE } })).text();
    const alexTask = await open(wrong.link);
    const no = person(ALEX, { approve: async () => ({ approved: false }) });
    assert.equal((await runTask(wrong.link, no.value, local)).status, "cancelled");
    assert.notEqual(await open(wrong.link), alexTask, "each phone gets its own task");
    const res = await fetch(`${server.origin}/checkin`, {
      method: "POST",
      headers: { "Idempotency-Key": "key-0000000000000009" },
      body: JSON.stringify({ task: alexTask, decision: "approve", values: { full_name: ALEX.full_name, booking_reference: ALEX.booking_reference } }),
    });
    assert.equal(res.status, 200, "a stranger's failure and cancel didn't use up the code");
    await wrong.waitFor("done");

    const guessed = await openScreen(server.origin);
    for (let i = 0; i < 5; i += 1) await runTask(guessed.link, person({ ...ALEX, booking_reference: `HV-000${i}` }).value, local);
    await guessed.waitFor("failed");
    await assert.rejects(runTask(guessed.link, person(ALEX).value, local), { code: "ERR_TASK_FETCH" });
  } finally {
    await server.close();
  }
});

test("scanning the code doesn't let someone watch the screen's feed", async () => {
  const server = await startServer(0, hotel);
  try {
    const screen = await openScreen(server.origin);
    assert.equal((await fetch(`${server.origin}/screen/events?session=${screen.session}&token=guess`)).status, 403);
    assert.equal((await fetch(`${server.origin}/screen/events?session=${screen.session}`)).status, 403);
  } finally {
    await server.close();
  }
});

test("a retry with the same key gets the same answer, and a new key is refused", async () => {
  const server = await startServer(0, hotel);
  try {
    const screen = await openScreen(server.origin);
    const task = await (await fetch(screen.link, { headers: { Accept: TASK_MEDIA_TYPE } })).text();
    const post = (key: string, values: object) =>
      fetch(`${server.origin}/checkin`, {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify({ task, decision: "approve", values }),
      });
    const values = { full_name: ALEX.full_name, booking_reference: ALEX.booking_reference };
    assert.equal((await post("key-0000000000000001", { ...values, email: "a@b.example" })).status, 400, "unasked detail");
    const first = await (await post("key-0000000000000001", values)).text();
    assert.equal(await (await post("key-0000000000000001", values)).text(), first);
    assert.equal((await post("key-0000000000000002", values)).status, 409);
  } finally {
    await server.close();
  }
});

test("a normal browser gets a web page from the same link", async () => {
  const server = await startServer(0, hotel);
  try {
    const screen = await openScreen(server.origin);
    const res = await fetch(screen.link, { headers: { Accept: "text/html" } });
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  } finally {
    await server.close();
  }
});

const ADDRESS = {
  street_address: "12 Alder Street",
  address_locality: "San Francisco",
  address_region: "CA",
  postal_code: "94107",
  address_country: "US",
};
const SHOPPING = { ...local, ucpAgentProfile: "https://agent.example/profile", pollMs: 5 };

let transport: "rest" | "mcp" = "rest";
/** Runs a shopping test once for each way of talking to the shop. */
function shopTest(name: string, run: () => Promise<void>) {
  for (const each of ["rest", "mcp"] as const) {
    test(`${name} (${each.toUpperCase()})`, async () => {
      transport = each;
      await run().finally(() => { transport = "rest"; });
    });
  }
}

/** Runs the shop and Mock Pay, and buys with the given saved details. Colors not saved are chosen as Moss. */
async function withShop(run: (buy: (details: Record<string, string>, paysInApp: boolean) => Promise<{
  outcome: Awaited<ReturnType<typeof runTask>>; sheets: Sheet[]; asked: ProductChoice[]; opened: string[];
}>, pay: string, origin: string) => Promise<void>) {
  const pay = await startServer(0, mockPay);
  const server = await startServer(0, (origin) => shop(origin, { mockPayUrl: pay.origin, transport }));
  try {
    await run(async (details, paysInApp) => {
      const asked: ProductChoice[] = [];
      const opened: string[] = [];
      const buyer = person({ full_name: "Alex Rivera", email: "alex.k7q2@relay.example", ...details }, {
        address: ADDRESS,
        mayShareZip: async () => true,
        chooseVariant: async (product) => {
          asked.push(product);
          const saved = matchOptions(product, details);
          return Object.keys(saved).length > 0 ? saved : { Color: "Moss" };
        },
        openUrl: async (url) => {
          opened.push(url);
          await fetch(url, { method: "POST" });
        },
      });
      const paymentHandlers = paysInApp ? [mockPayHandler(pay.origin)] : [];
      const outcome = await runTask(`${server.origin}/ad/trail-pro`, buyer.value, { ...SHOPPING, paymentHandlers });
      return { outcome, sheets: buyer.sheets, asked, opened };
    }, pay.origin, server.origin);
  } finally {
    await server.close();
    await pay.close();
  }
}

shopTest("shopping: one ad code, one approval, and the order is paid for in the app", async () => {
  await withShop(async (buy) => {
    const { outcome, sheets, opened } = await buy({ size: "10" }, true);
    assert.equal(outcome.status, "done");
    assert.equal(outcome.message, "Order placed for 160.95 USD.");
    assert.match(outcome.reference ?? "", /^ord_/);
    assert.deepEqual([sheets.length, opened.length], [1, 0]);
    assert.equal(sheets[0].lines[0].label, "1 x Trail Runner Pro · Size: 10 · Color: Moss");
    assert.equal(sheets[0].placesOrder, true);
  });
});

shopTest("shopping: without a shared payment method, the person pays on the shop's page", async () => {
  await withShop(async (buy) => {
    const { outcome, sheets, opened } = await buy({ size: "10" }, false);
    assert.equal(outcome.status, "done");
    assert.deepEqual([sheets.length, opened.length, sheets[0].price?.text], [1, 1, "160.95 USD"]);
    assert.ok(sheets[0].finishesOn);
  });
});

shopTest("shopping: an out-of-stock color is refused and another is chosen", async () => {
  await withShop(async (buy) => {
    const { asked, sheets } = await buy({ size: "10.5", color: "Slate" }, true);
    assert.equal(asked[1].problem, "Out of stock: 10.5, Slate.");
    assert.equal(sheets[0].lines[0].label, "1 x Trail Runner Pro · Size: 10.5 · Color: Moss");
  });
});

test("Mock Pay: a token works once, and only for its own shop, checkout and amount", async () => {
  await withShop(async (_buy, pay, origin) => {
    const post = async (path: string, body: object) => fetch(`${pay}${path}`, { method: "POST", body: JSON.stringify(body) });
    const terms = { shop: origin, amount: 16095, currency: "USD" };
    const newToken = async () => {
      const res = await post("/tokens", { ...terms, binding: { type: "dev.ucp.shopping.checkout", id: "chk_a" } });
      return ((await res.json()) as { token: string }).token;
    };
    const token = await newToken();
    const charge = { ...terms, checkoutId: "chk_a", token };
    for (const wrong of [{ amount: 16096 }, { checkoutId: "chk_b" }, { shop: "https://evil.example" }, { currency: "EUR" }, { token: "made-up" }]) {
      assert.equal((await post("/charges", { ...charge, ...wrong })).status, 402, JSON.stringify(wrong));
    }
    assert.equal((await post("/charges", charge)).status, 201);
    assert.equal((await post("/charges", charge)).status, 402, "second use");
  });
});

test("shopping: two payments at once take one charge and place one order", async () => {
  let charges = 0;
  const pay = await startServer(0, () => {
    const handler = mockPay();
    return async (req, res) => {
      if (req.path === "/charges") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        res.on("finish", () => { if (res.statusCode === 201) charges += 1; });
      }
      return handler(req, res);
    };
  });
  const server = await startServer(0, (origin) => shop(origin, { mockPayUrl: pay.origin }));
  try {
    const call = (method: string, path: string, key: string, body: object) =>
      fetch(`${server.origin}/ucp/checkout-sessions${path}`, { method, headers: { "UCP-Agent": "p", "Idempotency-Key": key }, body: JSON.stringify(body) });
    const { id } = (await (await call("POST", "", "k1", { line_items: [{ item: { id: "trail-runner-pro-10-slate" }, quantity: 1 }] })).json()) as { id: string };
    await call("PUT", `/${id}`, "k2", { buyer: { email: "a@b.example" }, fulfillment: { methods: [{ destinations: [ADDRESS] }] } });
    const payment = async () => {
      const terms = { shop: server.origin, amount: 16095, currency: "USD", binding: { type: "dev.ucp.shopping.checkout", id } };
      const { token } = (await (await fetch(`${pay.origin}/tokens`, { method: "POST", body: JSON.stringify(terms) })).json()) as { token: string };
      return { payment: { instruments: [{ handler_id: "mock_pay_1", credential: { token } }] } };
    };
    const [first, second] = [await payment(), await payment()];
    const [a, repeat, b] = await Promise.all([
      call("POST", `/${id}/complete`, "c1", first),
      call("POST", `/${id}/complete`, "c1", first),
      call("POST", `/${id}/complete`, "c2", second),
    ]);
    const [order, same] = (await Promise.all([a.json(), repeat.json()])) as { order: { id: string } }[];
    assert.ok(order.order.id);
    assert.deepEqual([same.order.id, b.status, charges], [order.order.id, 409, 1]);
  } finally {
    await server.close();
    await pay.close();
  }
});

test("shopping: without a way to choose a variant, the shop's page opens", async () => {
  const server = await startServer(0, shop);
  try {
    const opened: string[] = [];
    const buyer = person({}, { openUrl: async (url) => void opened.push(url) });
    assert.equal((await runTask(`${server.origin}/ad/trail-pro`, buyer.value, SHOPPING)).status, "handed_off");
    assert.deepEqual(opened, [`${server.origin}/ad/trail-pro`]);
  } finally {
    await server.close();
  }
});
