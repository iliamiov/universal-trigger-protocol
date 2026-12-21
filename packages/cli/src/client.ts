import crypto from "node:crypto";
import {
  assertSchema,
  formatMoney,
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
  firstTime: boolean;
  title: string;
  summary?: string;
  place?: string;
  notice?: string;
  matchCode?: string;
  shares: { field: string; label: string; reason: string; value: string }[];
  /** `value` is missing when the app would have to ask for it. */
  optional: { field: string; label: string; reason: string; value?: string }[];
  lines: { label: string; amount: string }[];
  price?: { upTo: boolean; amount: number; currency: string; text: string; paidWith: string };
  /** True when approving places the order and pays for it. */
  placesOrder?: boolean;
  /** Set when the person finishes on another page after approving. */
  finishesOn?: string;
}

/** A product with options still to choose, such as a size and a color. The option names are the shop's own. */
export interface ProductChoice {
  shop: string;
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
  fill?(ask: Ask): Promise<string | undefined>;
  openUrl(url: string): Promise<void>;
  /**
   * Picks values for one or more options that aren't chosen yet, as `{ optionName: label }`. An AI app would
   * match them against what it knows about the person, or ask. Returning undefined stops the purchase.
   */
  chooseVariant?(product: ProductChoice): Promise<Record<string, string> | undefined>;
  /** Whether a shop may see the person's ZIP code before they buy. Asked once, then remembered. */
  mayShareZip?(shop: string): Promise<boolean>;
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

export function baseSheet(task: Task, person: Person): Sheet {
  return {
    issuerName: task.issuer_name,
    domain: new URL(task.issuer).host,
    firstTime: !person.knownIssuers.has(task.issuer),
    title: task.title,
    summary: task.summary,
    place: task.place,
    notice: task.notice,
    matchCode: task.screen?.match_code,
    shares: [],
    optional: [],
    lines: [],
  };
}

function assertChoice(ask: Ask, value: string): void {
  if (ask.options && !ask.options.includes(value)) {
    throw new TriggerError("ERR_INVALID_CHOICE", `"${value}" is not a choice for "${ask.label}"`);
  }
}

async function submitSheet(task: Task, person: Person, values: Map<string, string>): Promise<Sheet> {
  const sheet = baseSheet(task, person);
  for (const ask of task.asks) {
    let value = values.get(ask.field);
    // Custom questions are never answered from stored details, because the label is the issuer's own text.
    if (value === undefined && !ask.field.startsWith("custom:")) value = person.details[ask.field];
    if (value !== undefined && ask.options && !ask.options.includes(value)) value = undefined;
    if (value === undefined && ask.required) value = await person.fill?.(ask);
    const { field, label, reason } = ask;
    if (!ask.required) {
      sheet.optional.push({ field, label, reason, ...(value ? { value } : {}) });
      continue;
    }
    if (!value) throw new TriggerError("ERR_MISSING_VALUE", `"${label}" is needed for this task`);
    assertChoice(ask, value);
    values.set(field, value);
    sheet.shares.push({ field, label, reason, value });
  }
  const { cost } = task;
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

/** Matches saved details to a product's options by name, skipping values that aren't sold or are out of stock. */
export function matchOptions(product: ProductChoice, details: Record<string, string>): Record<string, string> {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const matches: Record<string, string> = {};
  for (const option of product.options) {
    if (Object.hasOwn(product.chosen, option.name)) continue;
    const saved = Object.entries(details).find(([name]) => same(name, option.name))?.[1];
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

async function send(opened: OpenedTask, submission: Submission, key: string, opts: NetOptions): Promise<Response> {
  const { action } = opened.task;
  if (action.type !== "submit") throw new Error("send() needs a submit action");
  assertSchema("submission", submission);
  const request = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: `${RESULT_MEDIA_TYPE}, ${TASK_MEDIA_TYPE}`,
      "Idempotency-Key": key,
    },
    body: JSON.stringify(submission),
  };
  try {
    return (await safeFetch(action.url, request, opts)).res;
  } catch (err) {
    if (err instanceof TriggerError) throw err;
    // The connection dropped. The same key makes one retry safe.
    return (await safeFetch(action.url, request, opts)).res;
  }
}

async function runSubmit(first: OpenedTask, person: Person, opts: ClientOptions): Promise<Outcome> {
  let opened = first;
  let approvedSheet: Sheet | null = null;
  let chosen: string[] = [];
  const values = new Map<string, string>();

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const { task } = opened;
    const sheet = await submitSheet(task, person, values);
    if (!approvedSheet || needsNewApproval(approvedSheet, sheet)) {
      const answer = await person.approve(sheet);
      if (!answer.approved) {
        await send(opened, { task: opened.jws, decision: "cancel", values: {} }, crypto.randomUUID(), opts).catch(() => {});
        return { status: "cancelled", message: "Nothing was shared." };
      }
      chosen = answer.optional ?? [];
      approvedSheet = sheet;
    }
    // Ask for chosen optional details the app doesn't hold. The person may still leave them blank.
    for (const item of sheet.optional) {
      if (!chosen.includes(item.field)) continue;
      const ask = task.asks.find(({ field }) => field === item.field) as Ask;
      item.value ??= (await person.fill?.(ask)) || undefined;
      if (item.value === undefined) continue;
      assertChoice(ask, item.value);
      values.set(item.field, item.value);
    }
    const shared = [...sheet.shares, ...sheet.optional.filter((item) => chosen.includes(item.field) && item.value)];
    const submission: Submission = {
      task: opened.jws,
      decision: "approve",
      values: Object.fromEntries(shared.map((item) => [item.field, item.value as string])),
    };

    let res: Response;
    try {
      res = await send(opened, submission, crypto.randomUUID(), opts);
    } catch (err) {
      if (err instanceof TriggerError) throw err;
      return { status: "unknown", message: `${task.issuer_name} didn't answer. Check with them before trying again.` };
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    const body = (await readLimited(res)).trim();

    if (res.ok && type === RESULT_MEDIA_TYPE) {
      const { status, message, reference, details } = verifyResult(body, opened.keys, task);
      return { status, message, reference, details };
    }
    if (res.status === 409 && type === TASK_MEDIA_TYPE) {
      const next = verifyTask(body, opened.keys, task.issuer, opts);
      if (next.type !== task.type || next.action.type !== "submit" || next.screen?.session !== task.screen?.session) {
        throw new TriggerError("ERR_TASK_CHANGED", "The site replaced this with a different task");
      }
      opened = { ...opened, jws: body, task: next };
      continue;
    }
    throw new TriggerError("ERR_SUBMIT", `${task.issuer_name} refused the request (${res.status})`);
  }
  throw new TriggerError("ERR_TOO_MANY_CHANGES", "The terms kept changing, so nothing was approved");
}

/** Opens the link from a trigger and carries the task through to its result. */
export async function runTask(url: string, person: Person, opts: ClientOptions = {}): Promise<Outcome & { issuer: string }> {
  const opened = await openTask(url, opts);
  return { ...(await run(opened, person, opts)), issuer: opened.task.issuer };
}

async function run(opened: OpenedTask, person: Person, opts: ClientOptions): Promise<Outcome> {
  const { task } = opened;
  if (task.action.type === "submit") return runSubmit(opened, person, opts);
  if (task.action.type === "ucp" && opts.ucpAgentProfile) {
    const outcome = await runUcpCheckout(task, person, { ...opts, ucpAgentProfile: opts.ucpAgentProfile });
    if (outcome) return outcome;
  }
  await person.openUrl(task.web_url);
  return { status: "handed_off", message: `Continue on ${task.issuer_name}'s page.`, url: task.web_url };
}
