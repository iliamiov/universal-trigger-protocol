import crypto from "node:crypto";
import {
  assertSchema,
  formatMoney,
  NotATaskError,
  openTask,
  TriggerError,
  readLimited,
  RESULT_MEDIA_TYPE,
  safeFetch,
  TASK_MEDIA_TYPE,
  verifyResult,
  verifyTask,
} from "@universaltrigger/core";
import type { Ask, NetOptions, OpenedTask, Result, Submission, Task } from "@universaltrigger/core";
import type { PaymentHandler } from "./payment.ts";
import { runUcpCheckout } from "./ucp.ts";

const MAX_ROUNDS = 3;

/** Everything the approval sheet shows. Built by code from checked fields, never written by an AI model. */
export interface Sheet {
  issuerName: string;
  domain: string;
  /** False only for an ordinary web page, which nobody signed. */
  domainConfirmed: boolean;
  firstTime: boolean;
  title: string;
  summary?: string;
  place?: string;
  notice?: string;
  matchCode?: string;
  /** `label` is the app's own name for a standard field. A custom question keeps the business's words and is marked. */
  shares: { field: string; label: string; reason: string; value: string; custom?: boolean }[];
  /** `value` is missing when the app would have to ask for it. */
  optional: { field: string; label: string; reason: string; value?: string; custom?: boolean }[];
  /** Details the app holds that this task doesn't get. */
  notShared: string[];
  lines: { label: string; amount: string }[];
  price?: { upTo: boolean; amount: number; currency: string; text: string; paidWith: string };
  /** The business says there is no charge. */
  free?: boolean;
  /** True when approving places the order and pays for it. */
  placesOrder?: boolean;
  /** Set when the person finishes on another page after approving. */
  finishesOn?: string;
  /** Set when approving only opens this web page. `why` says so if the app had hoped to do more. */
  opensPage?: { url: string; why?: string };
}

/** Who is asking. Apps show this before any question that comes ahead of the approval sheet. */
export interface Asker {
  /** The business's own name for itself. Only the domain is confirmed. */
  name: string;
  domain: string;
  firstTime: boolean;
}

/** A product with options still to choose, such as a size and a color. The option names are the shop's own. */
export interface ProductChoice {
  shop: Asker;
  title: string;
  /** `available` is false when the value can't be bought with what's chosen so far, and missing when the shop hasn't said. */
  options: { name: string; values: { label: string; available?: boolean }[] }[];
  /** Options already chosen, by name. */
  chosen: Record<string, string>;
  /** Why the last choice didn't work, if it didn't. */
  problem?: string;
}

/** The same field names as a UCP postal address. */
export interface PostalAddress {
  street_address: string;
  extended_address?: string;
  address_locality: string;
  address_region?: string;
  postal_code: string;
  address_country: string;
}

export interface Person {
  /** Details the app already holds, keyed by field name. */
  details: Record<string, string>;
  /** Where orders are delivered. Sent to a shop only after the person approves an order. */
  address?: PostalAddress;
  knownIssuers: ReadonlySet<string>;
  /** Shows the sheet. `optional` lists the optional fields the person switched on. */
  approve(sheet: Sheet): Promise<{ approved: boolean; optional?: string[] }>;
  /** Asks the person for a value the app doesn't hold. For optional details, only after they choose to share it. */
  fill?(ask: Ask, asker: Asker): Promise<string | undefined>;
  openUrl(url: string): Promise<void>;
  /**
   * Picks values for one or more options that aren't chosen yet, as `{ optionName: label }`. The shop sees them at
   * once, before the approval sheet, so the person must confirm them here, including a saved size. Returning
   * undefined stops the purchase.
   */
  chooseVariant?(product: ProductChoice): Promise<Record<string, string> | undefined>;
  /** Whether this shop may see the person's ZIP code before they buy. An answer counts for one domain only. */
  mayShareZip?(shop: Asker): Promise<boolean>;
}

export interface Outcome {
  status: "done" | "failed" | "cancelled" | "handed_off" | "unknown";
  message: string;
  reference?: string;
  details?: Result["details"];
  url?: string;
}

export interface ClientOptions extends NetOptions {
  /** This app's hosted UCP profile. Without one, shopping opens the shop's web page. */
  ucpAgentProfile?: string;
  /** The ways this app can pay, in the person's order of preference. Without a match, they pay on the shop's page. */
  paymentHandlers?: PaymentHandler[];
  pollMs?: number;
  pollLimit?: number;
}

export function askerOf(task: Task, person: Person): Asker {
  return { name: task.issuer_name, domain: new URL(task.issuer).host, firstTime: !person.knownIssuers.has(task.issuer) };
}

/** The app's own names for standard fields, so a business can't ask for an email address and call it something else. */
const FIELD_LABELS: Record<string, string> = {
  full_name: "Full name",
  recipient_name: "Recipient's name",
  email: "Email",
  phone: "Phone number",
  postal_address: "Home address",
  postal_code: "ZIP code",
  date_of_birth: "Date of birth",
  booking_reference: "Booking reference",
  loyalty_number: "Account or loyalty number",
  vehicle_plate: "License plate",
  allergies: "Allergies",
  emergency_contact: "Emergency contact",
};

const askLabel = (ask: Ask): string => (ask.field.startsWith("custom:") ? ask.label : FIELD_LABELS[ask.field]);

/** What the app holds but this task doesn't get. `fields` are the ones it asks for, `pays` whether it takes a payment. */
export function notShared(person: Person, fields: string[], pays: boolean, opts: ClientOptions): string[] {
  const asked = new Set(fields);
  const held = Object.keys(FIELD_LABELS).filter((field) => person.details[field] || (field === "postal_address" && person.address));
  const labels = held.filter((field) => !asked.has(field)).map((field) => FIELD_LABELS[field]);
  return !pays && opts.paymentHandlers?.length ? [...labels, "Payment card"] : labels;
}

export function baseSheet(task: Task, person: Person): Sheet {
  const { name, domain, firstTime } = askerOf(task, person);
  return {
    issuerName: name,
    domain,
    domainConfirmed: true,
    firstTime,
    title: task.title,
    summary: task.summary,
    place: task.place,
    notice: task.notice,
    matchCode: task.screen?.match_code,
    shares: [],
    optional: [],
    notShared: [],
    lines: [],
  };
}

function assertChoice(ask: Ask, value: string): void {
  if (ask.options && !ask.options.includes(value)) {
    throw new TriggerError("ERR_INVALID_CHOICE", `"${value}" is not a choice for "${ask.label}"`);
  }
}

/** Lengths and first digits that card networks use, so barcodes and phone serial numbers are left alone. */
const CARD_RE = /^(4\d{15}|4\d{18}|5\d{15}|2[2-7]\d{14}|3[47]\d{13}|3[0689]\d{12}|35\d{14}|6\d{15,18})$/;
const passesCardCheck = (digits: string): boolean =>
  CARD_RE.test(digits) &&
  [...digits].reverse().map(Number).reduce((sum, digit, i) => sum + (i % 2 ? (digit > 4 ? digit * 2 - 9 : digit * 2) : digit), 0) % 10 === 0;

/** Finds a card number however it is spaced, and with a CVV or expiry date typed after it. */
function hasCardNumber(text: string): boolean {
  return (text.match(/\d(?:[ -]*\d)+/g) ?? []).some((run) => {
    const groups = run.split(/[ -]+/);
    return groups.some((_, from) => groups.slice(from).some((__, i) => passesCardCheck(groups.slice(from, from + i + 1).join(""))));
  });
}

/** A card number typed into a business's own question goes no further, whatever the question called it. */
function assertNotCard(ask: Ask, value: string): void {
  if (ask.field.startsWith("custom:") && hasCardNumber(value)) {
    throw new TriggerError("ERR_CARD_NUMBER", `"${ask.label}" got what looks like a card number, so nothing was sent`);
  }
}

async function submitSheet(task: Task, person: Person, values: Map<string, string>, opts: ClientOptions): Promise<Sheet> {
  const sheet = baseSheet(task, person);
  const asker = askerOf(task, person);
  for (const ask of task.asks) {
    let value = values.get(ask.field);
    // Custom questions are never answered from stored details, because the label is the issuer's own text.
    if (value === undefined && !ask.field.startsWith("custom:")) value = person.details[ask.field];
    if (value !== undefined && ask.options && !ask.options.includes(value)) value = undefined;
    if (value === undefined && ask.required) value = await person.fill?.({ ...ask, label: askLabel(ask) }, asker);
    const { field, reason } = ask;
    const custom = field.startsWith("custom:");
    const label = askLabel(ask);
    const mark = custom ? { custom } : {};
    if (!ask.required) {
      sheet.optional.push({ field, label, reason, ...mark, ...(value ? { value } : {}) });
      continue;
    }
    if (!value) throw new TriggerError("ERR_MISSING_VALUE", `"${label}" is needed for this task`);
    assertChoice(ask, value);
    assertNotCard(ask, value);
    values.set(field, value);
    sheet.shares.push({ field, label, reason, value, ...mark });
  }
  const { cost } = task;
  const free = cost?.kind === "free";
  sheet.notShared = notShared(person, task.asks.map((ask) => ask.field), !free, opts);
  if (free) sheet.free = true;
  if (cost && cost.kind !== "free") {
    sheet.price = {
      upTo: cost.kind === "up_to",
      amount: cost.amount,
      currency: cost.currency,
      text: formatMoney(cost),
      paidWith: cost.paid_with,
    };
  }
  return sheet;
}

/** Names no product option may use to get at a saved detail, whatever the shop's spelling. */
const PERSONAL_NAMES = new Set(
  [...Object.keys(FIELD_LABELS), ...Object.values(FIELD_LABELS), "name", "address", "city", "zip", "zipcode", "postcode", "birthday", "dob"].map(squash),
);
function squash(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Suggests saved shopping preferences, such as a size, for a product's options. The shop chooses the option names, so
 * pass preferences only, never the person's details, and let the person confirm the result before it is sent.
 */
export function matchOptions(product: ProductChoice, preferences: Record<string, string>): Record<string, string> {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const matches: Record<string, string> = {};
  for (const option of product.options) {
    if (Object.hasOwn(product.chosen, option.name) || PERSONAL_NAMES.has(squash(option.name))) continue;
    const saved = Object.entries(preferences).find(([name]) => same(name, option.name))?.[1];
    const value = saved === undefined ? undefined : option.values.find((item) => item.available !== false && same(item.label, saved));
    if (value) matches[option.name] = value.label;
  }
  return matches;
}

/** A lower price needs no new approval. Any other change to the sheet does. */
export function needsNewApproval(before: Sheet, after: Sheet): boolean {
  const { price: oldPrice, lines: oldLines, ...oldRest } = before;
  const { price: newPrice, lines: newLines, ...newRest } = after;
  if (JSON.stringify(oldRest) !== JSON.stringify(newRest)) return true;
  // Amounts on a line may fall with the total, but what each line says may not change.
  const labels = (lines: Sheet["lines"]) => JSON.stringify(lines.map((line) => line.label));
  if (labels(oldLines) !== labels(newLines)) return true;
  if (!newPrice) return false;
  if (!oldPrice) return true;
  return (
    newPrice.currency !== oldPrice.currency ||
    newPrice.amount > oldPrice.amount ||
    newPrice.paidWith !== oldPrice.paidWith ||
    (newPrice.upTo && !oldPrice.upTo)
  );
}

interface Answer {
  status: number;
  type: string;
  body: string;
}

async function post(opened: OpenedTask, submission: Submission, key: string, opts: NetOptions): Promise<Answer> {
  const { action } = opened.task;
  if (action.type !== "submit") throw new Error("post() needs a submit action");
  assertSchema("submission", submission);
  const headers = {
    "Content-Type": "application/json",
    Accept: `${RESULT_MEDIA_TYPE}, ${TASK_MEDIA_TYPE}`,
    "Idempotency-Key": key,
  };
  const { res } = await safeFetch(action.url, { method: "POST", headers, body: JSON.stringify(submission) }, opts);
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  return { status: res.status, type, body: (await readLimited(res)).trim() };
}

/**
 * Sends an approval. Once it has left, only a clear answer says what happened: a dropped connection, a server error
 * or a cut-off reply may all follow a charge. The same key makes one repeat safe. Null means it's still unclear.
 */
async function sendApproval(opened: OpenedTask, submission: Submission, opts: NetOptions): Promise<Answer | null> {
  assertSchema("submission", submission);
  const key = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await post(opened, submission, key, opts).catch(() => null);
    if (!answer || answer.status >= 500 || [408, 425, 429].includes(answer.status)) continue;
    const { status, type } = answer;
    if (status < 300 && type === RESULT_MEDIA_TYPE) return answer;
    if (status === 409 && type === TASK_MEDIA_TYPE) return answer;
    // A refusal is only clear the first time. After a lost answer it may just mean "I already did this".
    if (status >= 400 && attempt === 0) return answer;
    return null;
  }
  return null;
}

/** Runs `work`. If it stops with an error after `sent.details` turned true, the error says who already has them. */
export async function tellIfSent<T>(name: string, work: (sent: { details: boolean }) => Promise<T>): Promise<T> {
  const sent = { details: false };
  try {
    return await work(sent);
  } catch (err) {
    if (!sent.details || !(err instanceof TriggerError)) throw err;
    throw new TriggerError(err.code, `${err.message}. ${name} already has the details you approved`);
  }
}

const runSubmit = (first: OpenedTask, person: Person, opts: ClientOptions): Promise<Outcome> =>
  tellIfSent(first.task.issuer_name, (sent) => submitRounds(first, person, opts, sent));

async function submitRounds(first: OpenedTask, person: Person, opts: ClientOptions, sent: { details: boolean }): Promise<Outcome> {
  let opened = first;
  let approvedSheet: Sheet | null = null;
  let chosen: string[] = [];
  const values = new Map<string, string>();

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const { task } = opened;
    const sheet = await submitSheet(task, person, values, opts);
    if (!approvedSheet || needsNewApproval(approvedSheet, sheet)) {
      const answer = await person.approve(sheet);
      if (!answer.approved) {
        await post(opened, { task: opened.jws, decision: "cancel", values: {} }, crypto.randomUUID(), opts).catch(() => {});
        const message = sent.details
          ? `Cancelled. ${task.issuer_name} already has the details you approved before the terms changed.`
          : "Nothing was shared.";
        return { status: "cancelled", message };
      }
      chosen = answer.optional ?? [];
      approvedSheet = sheet;
    }
    // Ask for chosen optional details the app doesn't hold. The person may still leave them blank.
    for (const item of sheet.optional) {
      if (!chosen.includes(item.field)) continue;
      const ask = task.asks.find(({ field }) => field === item.field) as Ask;
      item.value ??= (await person.fill?.({ ...ask, label: askLabel(ask) }, askerOf(task, person))) || undefined;
      if (item.value === undefined) continue;
      assertChoice(ask, item.value);
      assertNotCard(ask, item.value);
      values.set(item.field, item.value);
    }
    const shared = [...sheet.shares, ...sheet.optional.filter((item) => chosen.includes(item.field) && item.value)];
    const submission: Submission = {
      task: opened.jws,
      decision: "approve",
      values: Object.fromEntries(shared.map((item) => [item.field, item.value as string])),
    };

    const unclear: Outcome = {
      status: "unknown",
      message: `${task.issuer_name} hasn't confirmed whether this went through. Check with them before trying again.`,
    };
    const answer = await sendApproval(opened, submission, opts);
    if (!answer) return unclear;
    if (shared.length > 0) sent.details = true;
    if (answer.type === RESULT_MEDIA_TYPE && answer.status < 300) {
      try {
        const { status, message, reference, details } = verifyResult(answer.body, opened.keys, task);
        return { status, message, reference, details };
      } catch {
        return unclear; // The business answered, but not with a result we can trust.
      }
    }
    if (answer.type === TASK_MEDIA_TYPE) {
      let next: Task;
      try {
        next = verifyTask(answer.body, opened.keys, task.issuer, opts);
      } catch {
        return unclear;
      }
      if (next.type !== task.type || next.action.type !== "submit" || next.screen?.session !== task.screen?.session) {
        throw new TriggerError("ERR_TASK_CHANGED", "The site replaced this with a different task");
      }
      opened = { ...opened, jws: answer.body, task: next };
      continue;
    }
    throw new TriggerError("ERR_SUBMIT", `${task.issuer_name} refused the request (${answer.status})`);
  }
  throw new TriggerError("ERR_TOO_MANY_CHANGES", "The terms kept changing, so the task was stopped");
}

/** Opens a web page, but only after the person has seen where it goes. A trigger alone never opens anything. */
async function openPage(sheet: Sheet, person: Person): Promise<Outcome> {
  const { url } = sheet.opensPage as { url: string };
  if (!(await person.approve(sheet)).approved) return { status: "cancelled", message: "Nothing was opened." };
  await person.openUrl(url);
  return { status: "handed_off", message: `Continue on ${sheet.domain}.`, url };
}

/** Opens the link from a trigger and carries the task through to its result. `issuer` is missing for a plain web page. */
export async function runTask(url: string, person: Person, opts: ClientOptions = {}): Promise<Outcome & { issuer?: string }> {
  let opened: OpenedTask;
  try {
    opened = await openTask(url, opts);
  } catch (err) {
    if (!(err instanceof NotATaskError)) throw err;
    // Most codes and tags in the world today are ordinary links, so offer the page instead of an error.
    const { host } = new URL(err.url);
    const empty = { shares: [], optional: [], notShared: [], lines: [] };
    const page = { issuerName: host, domain: host, domainConfirmed: false, firstTime: false, title: "Open this web page", ...empty };
    return openPage({ ...page, opensPage: { url: err.url } }, person);
  }
  return { ...(await run(opened, person, opts)), issuer: opened.task.issuer };
}

async function run(opened: OpenedTask, person: Person, opts: ClientOptions): Promise<Outcome> {
  const { task } = opened;
  if (task.action.type === "submit") return runSubmit(opened, person, opts);
  let why: string | undefined;
  if (task.action.type === "ucp") {
    why = "This app can't place the order itself, so you would finish on the shop's page.";
    if (opts.ucpAgentProfile) {
      const outcome = await runUcpCheckout(task, person, { ...opts, ucpAgentProfile: opts.ucpAgentProfile });
      if (outcome) return outcome;
    }
  }
  return openPage({ ...baseSheet(task, person), opensPage: { url: task.web_url, ...(why ? { why } : {}) } }, person);
}
