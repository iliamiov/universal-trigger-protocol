import type crypto from "node:crypto";
import { signJws, verifyJws } from "./crypto.ts";
import { parseStrictJson } from "./ijson.ts";
import { readLimited, safeFetch, validateFetchUrl } from "./net.ts";
import type { NetOptions } from "./net.ts";
import { assertSchema } from "./schema.ts";
import { formatMoney, validateSafeString } from "./text.ts";
import { NotATaskError, TriggerError } from "./types.ts";
import type { IssuerMetadata, TriggerJwk, Result, Task } from "./types.ts";

export const TASK_MEDIA_TYPE = "application/universaltrigger-task+jwt";
export const RESULT_MEDIA_TYPE = "application/universaltrigger-result+jwt";
export const MAX_TASK_LIFETIME_SEC = 3600;
export const MAX_LINK_REDIRECTS = 2;
const CLOCK_SKEW_SEC = 60;
/**
 * A task must not ask for secrets. This catches honest mistakes and lazy attacks only: other wording or another
 * language gets past it, so apps must also mark custom questions as the business's own words.
 */
const SECRET_RE =
  /\b(card (number|no)|credit card|debit card|cvv2?|cvc2?|security code|pass ?(word|code|phrase)|pin (code|number)|(card|bank|account|security|enter your) pin|one[- ]time (code|password)|otp|2fa|verification code|social security|ssn|passport (number|no)|seed phrase|private key)\b/i;

export interface CheckOptions {
  allowLocalhost?: boolean;
  /** Unix seconds. Defaults to the current time. */
  now?: number;
}

function assertSafeStrings(value: unknown, path: string): void {
  if (typeof value === "string") {
    const res = validateSafeString(value, 2048);
    if (!res.ok) throw new TriggerError(res.code, `${path}: ${res.reason}`);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) assertSafeStrings(item, `${path}.${key}`);
  }
}

function assertIssuer(claimed: string, origin: string): void {
  if (claimed !== origin) {
    throw new TriggerError("ERR_ISSUER_MISMATCH", `"${claimed}" was served by "${origin}"`);
  }
}

function assertSameOrigin(url: string, origin: string, path: string, opts: CheckOptions): void {
  if (validateFetchUrl(url, opts).origin !== origin) {
    throw new TriggerError("ERR_CROSS_ORIGIN_URL", `${path} must stay on ${origin}`);
  }
}

/** Every rule a task must pass, whether it is about to be signed or was just received. */
export function checkTask(task: Task, origin: string, opts: CheckOptions = {}): Task {
  assertSchema("task", task);
  assertIssuer(task.issuer, origin);
  assertSafeStrings(task, "task");
  assertSameOrigin(task.web_url, origin, "web_url", opts);

  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const { issued_at: issued, expires_at: expires, action, cost } = task;
  if (issued > now + CLOCK_SKEW_SEC) throw new TriggerError("ERR_NOT_YET_VALID", "Task is dated in the future");
  if (expires <= now) throw new TriggerError("ERR_EXPIRED", "This task has expired. Scan, tap or open the link again.");
  if (expires <= issued || expires - issued > MAX_TASK_LIFETIME_SEC) {
    throw new TriggerError("ERR_LIFETIME", "Task must last between 1 second and 1 hour");
  }
  if (action.type === "submit") assertSameOrigin(action.url, origin, "action.url", opts);
  if (action.type !== "submit" && (cost || task.asks.length > 0)) {
    throw new TriggerError("ERR_ACTION_FIELDS", `A "${action.type}" action cannot carry cost or asks`);
  }
  if (action.type === "submit" && !cost) {
    throw new TriggerError("ERR_NO_COST", "A submit task must state its cost, even when it is free");
  }
  if (cost && cost.kind !== "free") formatMoney(cost);
  for (const { field, label, reason } of task.asks) {
    // Apps show their own names for standard fields, so only the business's own questions can ask for anything else.
    if (!field.startsWith("custom:")) continue;
    const text = `${field.replace(/[:_]/g, " ")} | ${label} | ${reason}`;
    // "PIN" in capitals is a secret. "Drop a map pin" isn't.
    if (SECRET_RE.test(text) || /\bPIN\b/.test(text) || /^pin$/i.test(label.trim())) {
      throw new TriggerError("ERR_ASKS_FOR_SECRET", `"${label}" asks for a secret, such as a card number or password`);
    }
  }
  if (new Set(task.asks.map((ask) => ask.field)).size !== task.asks.length) {
    throw new TriggerError("ERR_DUPLICATE_ASK", "The same field is asked for twice");
  }
  if (task.result_to.includes("screen") && !task.screen) {
    throw new TriggerError("ERR_NO_SCREEN", "result_to names a screen, but there is no screen session");
  }
  return task;
}

export function signTask(task: Task, key: crypto.KeyObject, kid: string, opts: CheckOptions = {}): string {
  checkTask(task, task.issuer, opts);
  return signJws(task, key, { typ: "universaltrigger-task+jwt", kid });
}

export function verifyTask(jws: string, keys: TriggerJwk[], origin: string, opts: CheckOptions = {}): Task {
  const { payload } = verifyJws<Task>(jws, keys, { expectedTyp: "universaltrigger-task+jwt" });
  return checkTask(payload, origin, opts);
}

export function signResult(result: Result, key: crypto.KeyObject, kid: string): string {
  assertSchema("result", result);
  assertSafeStrings(result, "result");
  return signJws(result, key, { typ: "universaltrigger-result+jwt", kid });
}

export function verifyResult(jws: string, keys: TriggerJwk[], task: Task): Result {
  const { payload } = verifyJws<Result>(jws, keys, { expectedTyp: "universaltrigger-result+jwt" });
  assertSchema("result", payload);
  assertSafeStrings(payload, "result");
  assertIssuer(payload.issuer, task.issuer);
  if (payload.task_id !== task.id) {
    throw new TriggerError("ERR_WRONG_RESULT", "This result belongs to a different task");
  }
  return payload;
}

/** Loads the keys that speak for one origin. */
export async function fetchKeys(origin: string, opts: NetOptions = {}): Promise<TriggerJwk[]> {
  const url = `${origin}/.well-known/universaltrigger.json`;
  const { res } = await safeFetch(url, { headers: { Accept: "application/json" } }, opts);
  if (!res.ok) throw new TriggerError("ERR_METADATA", `${url} returned ${res.status}`);
  const metadata = parseStrictJson<IssuerMetadata>(await readLimited(res));
  assertSchema("metadata", metadata);
  assertIssuer(metadata.issuer, origin);
  return metadata.keys;
}

export interface OpenedTask {
  jws: string;
  task: Task;
  keys: TriggerJwk[];
}

/** Opens the link from a trigger (a QR code, an NFC tag, a button): fetches the signed task, then the keys of the site that finally served it. */
export async function openTask(url: string, opts: NetOptions & CheckOptions = {}): Promise<OpenedTask> {
  try {
    return await fetchTask(url, opts);
  } catch (err) {
    if (err instanceof TriggerError) throw err;
    throw new TriggerError("ERR_TASK_FETCH", "Couldn't reach the site behind this link");
  }
}

async function fetchTask(url: string, opts: NetOptions & CheckOptions): Promise<OpenedTask> {
  const { res, finalUrl } = await safeFetch(
    url,
    { headers: { Accept: TASK_MEDIA_TYPE } },
    { ...opts, maxRedirects: MAX_LINK_REDIRECTS },
  );
  // 406 is how a server says it has no task version of this page.
  if (res.status === 406) throw new NotATaskError(finalUrl.href);
  if (!res.ok) throw new TriggerError("ERR_TASK_FETCH", `${finalUrl.href} returned ${res.status}`);
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== TASK_MEDIA_TYPE) throw new NotATaskError(finalUrl.href);
  const jws = (await readLimited(res)).trim();
  const keys = await fetchKeys(finalUrl.origin, opts);
  return { jws, task: verifyTask(jws, keys, finalUrl.origin, opts), keys };
}
