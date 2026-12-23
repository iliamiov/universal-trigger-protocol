import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import * as core from "@universaltrigger/core";
import type { Result, Task } from "@universaltrigger/core";

const ORIGIN = "https://harborview.example";
const now = Math.floor(Date.now() / 1000);
const { publicJwk, privateKey } = core.generateEd25519Keypair("k1");
const exampleDir = new URL("../../../examples/", import.meta.url);
const readExample = (name: string) => JSON.parse(fs.readFileSync(new URL(name, exampleDir), "utf8"));
const task = (extra: Partial<Task> = {}): Task => ({
  ...readExample("checkin.task.json"),
  issued_at: now,
  expires_at: now + 300,
  ...extra,
});
const code = (expected: string) => (err: { code?: string }) => {
  assert.equal(err.code, expected);
  return true;
};
/** Signs without the checks, the way an attacker would. */
const forge = (payload: unknown) => core.signJws(payload, privateKey, { typ: "universaltrigger-task+jwt", kid: "k1" });
const meta = (issuer = ORIGIN) => ({ universaltrigger: "0.1", issuer, keys: [publicJwk] });

function site(routes: Record<string, () => Response>): typeof fetch {
  return (async (url: string) => routes[url]?.() ?? new Response("missing", { status: 404 })) as unknown as typeof fetch;
}
const jwt = (body: string) => new Response(body, { headers: { "Content-Type": core.TASK_MEDIA_TYPE } });

test("every example matches its schema and rules", () => {
  const files = fs.readdirSync(exampleDir);
  assert.ok(files.length >= 8);
  for (const file of files) {
    const kind = file.split(".")[1];
    if (kind === "json") continue;
    const value = readExample(file);
    core.assertSchema(kind as "task", value);
    if (kind === "task") core.checkTask(value, value.issuer, { now: value.issued_at });
  }
});

test("every JSON example in the specs matches its schema", () => {
  let count = 0;
  for (const file of ["core.md", "shopping-with-ucp.md"]) {
    const text = fs.readFileSync(new URL(`../../../spec/${file}`, import.meta.url), "utf8");
    for (const [, kind, json] of text.matchAll(/```json (task|result|submission|metadata)\n([\s\S]*?)```/g)) {
      core.assertSchema(kind as "task", JSON.parse(json));
      count += 1;
    }
  }
  assert.ok(count >= 4, `only ${count} spec examples found`);
});

test("a signed task and result survive the round trip", () => {
  const original = task();
  assert.deepEqual(core.verifyTask(core.signTask(original, privateKey, "k1"), [publicJwk], ORIGIN), original);
  const result: Result = { ...readExample("checkin.result.json"), task_id: original.id };
  assert.deepEqual(core.verifyResult(core.signResult(result, privateKey, "k1"), [publicJwk], original), result);
});

test("rejects a result for another task or from another issuer", () => {
  const result: Result = readExample("checkin.result.json");
  const other = core.signResult({ ...result, task_id: "tsk_something_else" }, privateKey, "k1");
  assert.throws(() => core.verifyResult(other, [publicJwk], task()), code("ERR_WRONG_RESULT"));
  const evil = core.signResult({ ...result, issuer: "https://evil.example" }, privateKey, "k1");
  assert.throws(() => core.verifyResult(evil, [publicJwk], task()), code("ERR_ISSUER_MISMATCH"));
});

test("a task can't be used as a result, or the reverse", () => {
  const signed = core.signTask(task(), privateKey, "k1");
  assert.throws(() => core.verifyResult(signed, [publicJwk], task()), code("ERR_INVALID_JWS_TYP"));
});

test("rejects changed, unsigned and revoked signatures", () => {
  const signed = core.signTask(task(), privateKey, "k1");
  const [head, , sig] = signed.split(".");
  const changed = Buffer.from(JSON.stringify(task({ issuer_name: "Someone Else" }))).toString("base64url");
  assert.throws(() => core.verifyTask(`${head}.${changed}.${sig}`, [publicJwk], ORIGIN), code("ERR_INVALID_SIGNATURE"));
  const none = Buffer.from('{"alg":"none","typ":"universaltrigger-task+jwt","kid":"k1"}').toString("base64url");
  assert.throws(() => core.verifyTask(`${none}.${changed}.`, [publicJwk], ORIGIN), code("ERR_FORBIDDEN_ALGORITHM"));
  const embedded = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "universaltrigger-task+jwt", kid: "k1", jwk: publicJwk })).toString("base64url");
  assert.throws(() => core.verifyTask(`${embedded}.${changed}.${sig}`, [publicJwk], ORIGIN), code("ERR_FORBIDDEN_ALGORITHM"));
  assert.throws(() => core.verifyTask(signed, [{ ...publicJwk, status: "revoked" }], ORIGIN), code("ERR_REVOKED_KEY"));
  assert.throws(() => core.verifyTask(signed, [], ORIGIN), code("ERR_UNKNOWN_KEY"));
});

test("refuses critical headers it doesn't understand", () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: "EdDSA", typ: "universaltrigger-task+jwt", kid: "k1", crit: ["exp"], exp: 1 })}.${encode(task())}`;
  const signed = `${input}.${crypto.sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
  assert.throws(() => core.verifyTask(signed, [publicJwk], ORIGIN), code("ERR_INVALID_JWS"));
});

test("ordinary questions aren't mistaken for secrets", () => {
  const asks = [["postal_code", "PIN code"], ["loyalty_number", "Library card number"], ["custom:map_pin", "Drop a map pin"], ["custom:gift", "Free lapel pin color"]];
  for (const [field, label] of asks) {
    assert.ok(core.signTask(task({ asks: [{ field, label, reason: "For your order", required: true }] }), privateKey, "k1"), label);
  }
});

test("a final dot doesn't hide a private address", () => {
  for (const host of ["localhost.", "metadata.google.internal.", "printer.local."]) {
    assert.throws(() => core.validateFetchUrl(`https://${host}/`), code("ERR_SSRF_BLOCKED"), host);
  }
  assert.equal(core.validateFetchUrl("https://shop.example/").host, "shop.example");
});

test("joiners are allowed where a language or emoji needs them, and nowhere else", () => {
  const ok = (text: string) => core.validateSafeString(text).ok;
  for (const text of ["\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "Love \u2764\ufe0f tee", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", "\u0915\u094d\u200d\u0937", "\u0645\u0650\u200c\u062e\u0648", "1\ufe0f\u20e3", "\u{1f44d}\u{1f3fd}"]) {
    assert.ok(ok(text), JSON.stringify(text));
  }
  for (const text of ["Total $1\ufe0f0\ufe0e0", "1\ufe0f\u200d\u{1f525}", "#\ufe0e", "a\u0301\u200cb", "pay\u200cpal", "pay\u200dpal", "a\ufe0fb", "\u200dabc", "abc\u200d", "a\u2028b", "\u202eabc", "\u3164", "   ", ""]) {
    assert.ok(!ok(text), JSON.stringify(text));
  }
});

test("accepts ES256 keys", () => {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "es", alg: "ES256" } as core.TriggerJwk;
  const signed = core.signJws(task(), pair.privateKey, { alg: "ES256", typ: "universaltrigger-task+jwt", kid: "es" });
  assert.equal(core.verifyTask(signed, [jwk], ORIGIN).issuer, ORIGIN);
});

test("rejects tasks that break a rule", () => {
  const cases: [string, unknown][] = [
    ["ERR_SCHEMA", { ...task(), surprise: true }],
    ["ERR_SCHEMA", { ...task(), universaltrigger: "1.0" }],
    ["ERR_SCHEMA", task({ asks: [{ field: "marketing_opt_in", label: "News", reason: "Offers", required: true }] })],
    ["ERR_SCHEMA", task({ cost: { kind: "exact", amount: 10.5, currency: "USD", paid_with: "Card" } })],
    ["ERR_SCHEMA", task({ result_to: ["person", "person"] })],
    ["ERR_UNSUPPORTED_CURRENCY", task({ cost: { kind: "exact", amount: 10, currency: "ZZZ", paid_with: "Card" } })],
    ["ERR_EXPIRED", task({ issued_at: now - 600, expires_at: now - 1 })],
    ["ERR_NOT_YET_VALID", task({ issued_at: now + 600, expires_at: now + 900 })],
    ["ERR_LIFETIME", task({ expires_at: now + 7200 })],
    ["ERR_CROSS_ORIGIN_URL", task({ action: { type: "submit", url: "https://evil.example/x" } })],
    ["ERR_CROSS_ORIGIN_URL", task({ web_url: "https://evil.example/x" })],
    ["ERR_ACTION_FIELDS", task({ action: { type: "web" } })],
    ["ERR_NO_COST", task({ cost: undefined })],
    ["ERR_ASKS_FOR_SECRET", task({ asks: [{ field: "custom:pay", label: "Card number and CVV", reason: "To verify you", required: true }] })],
    ["ERR_ASKS_FOR_SECRET", task({ asks: [{ field: "custom:code", label: "Code", reason: "The one-time code we sent", required: true }] })],
    ["ERR_ASKS_FOR_SECRET", task({ asks: [{ field: "custom:pin", label: "Your PIN", reason: "To unlock it", required: true }] })],
    ["ERR_ASKS_FOR_SECRET", task({ asks: [{ field: "custom:x", label: "Pin", reason: "To unlock it", required: true }] })],
    ["ERR_UNSAFE_STRING_BLANK", task({ asks: [{ field: "date_of_birth", label: "\u2800", reason: "For your record", required: true }] })],
    ["ERR_NO_SCREEN", { ...task(), screen: undefined }],
    ["ERR_DUPLICATE_ASK", task({ asks: [task().asks[0], task().asks[0]] })],
    ["ERR_UNSAFE_STRING_BIDI", task({ issuer_name: "Harborview\u202e Hotel" })],
    ["ERR_UNSAFE_STRING_CONTROL", task({ type: "checkin", title: "Check in\nFree" })],
  ];
  for (const [expected, payload] of cases) {
    assert.throws(() => core.verifyTask(forge(payload), [publicJwk], ORIGIN), code(expected));
  }
});

test("a site can't sign as another business", async () => {
  const evil = "https://evil.example";
  const spoof = forge(task()); // Claims to be the hotel.
  const lying = site({ [`${evil}/t`]: () => jwt(spoof), [`${evil}/.well-known/universaltrigger.json`]: () => Response.json(meta(evil)) });
  await assert.rejects(core.openTask(`${evil}/t`, { fetchImpl: lying }), code("ERR_ISSUER_MISMATCH"));
  const lyingKeys = site({ [`${evil}/t`]: () => jwt(spoof), [`${evil}/.well-known/universaltrigger.json`]: () => Response.json(meta()) });
  await assert.rejects(core.openTask(`${evil}/t`, { fetchImpl: lyingKeys }), code("ERR_ISSUER_MISMATCH"));
});

test("follows a short link to the real issuer, and checks every hop", async () => {
  const signed = core.signTask(task(), privateKey, "k1");
  const go = (to: string) => () => new Response(null, { status: 302, headers: { Location: to } });
  const routes = {
    "https://short.example/a": go(`${ORIGIN}/t`),
    [`${ORIGIN}/t`]: () => jwt(signed),
    [`${ORIGIN}/.well-known/universaltrigger.json`]: () => Response.json(meta()),
    "https://bad.example/a": go("http://169.254.169.254/latest"),
    "https://bad.example/b": go("https://10.0.0.1/"),
    "https://loop.example/a": go("https://loop.example/a"),
  };
  const opts = { fetchImpl: site(routes) };
  assert.equal((await core.openTask("https://short.example/a", opts)).task.issuer, ORIGIN);
  await assert.rejects(core.openTask("https://bad.example/a", opts), code("ERR_SSRF_BLOCKED"));
  await assert.rejects(core.openTask("https://bad.example/b", opts), code("ERR_SSRF_BLOCKED"));
  await assert.rejects(core.openTask("https://loop.example/a", opts), code("ERR_TOO_MANY_REDIRECTS"));
});

test("refuses key files that redirect, web pages and oversized bodies", async () => {
  const signed = core.signTask(task(), privateKey, "k1");
  const moved = site({
    [`${ORIGIN}/t`]: () => jwt(signed),
    [`${ORIGIN}/.well-known/universaltrigger.json`]: () => new Response(null, { status: 302, headers: { Location: "https://evil.example/k" } }),
  });
  await assert.rejects(core.openTask(`${ORIGIN}/t`, { fetchImpl: moved }), code("ERR_TOO_MANY_REDIRECTS"));
  const web = site({ [`${ORIGIN}/t`]: () => new Response("<html>", { headers: { "Content-Type": "text/html" } }) });
  await assert.rejects(core.openTask(`${ORIGIN}/t`, { fetchImpl: web }), code("ERR_NOT_A_TASK"));
  const big = site({ [`${ORIGIN}/t`]: () => jwt("a".repeat(core.MAX_BODY_BYTES + 1)) });
  await assert.rejects(core.openTask(`${ORIGIN}/t`, { fetchImpl: big }), code("ERR_PAYLOAD_TOO_LARGE"));
});

test("a shopping item names a variant or a product, never both, neither or a product option", () => {
  const shop: Task = { ...readExample("shop.task.json"), issued_at: now, expires_at: now + 300 };
  const check = (item: object) => () => core.checkTask({ ...shop, action: { type: "ucp", items: [item as core.UcpItem] } }, shop.issuer);
  assert.doesNotThrow(check({ id: "a", quantity: 1 }));
  assert.doesNotThrow(check({ product_id: "a", quantity: 1 }));
  for (const bad of [{ id: "a", product_id: "a", quantity: 1 }, { quantity: 1 }, { product_id: "a" }, { product_id: "a", quantity: 1, shoe_size: "10" }]) {
    assert.throws(check(bad), code("ERR_SCHEMA"));
  }
});

test("strict JSON refuses duplicate keys, and money keeps its decimals", () => {
  assert.throws(() => core.parseStrictJson('{"a":1,"a":2}'), code("ERR_DUPLICATE_JSON_KEY"));
  assert.equal(core.formatMoney({ amount: 1034, currency: "USD" }), "10.34 USD");
  assert.equal(core.formatMoney({ amount: 500, currency: "JPY" }), "500 JPY");
});
