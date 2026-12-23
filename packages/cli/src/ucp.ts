import crypto from "node:crypto";
import { formatMoney, parseStrictJson, TriggerError, readLimited, safeFetch, validateFetchUrl, validateSafeString } from "@universaltrigger/core";
import type { Task } from "@universaltrigger/core";
import { resolveItems } from "./catalog.ts";
import type { ResolvedItem } from "./catalog.ts";
import { askerOf, baseSheet, needsNewApproval, notShared, tellIfSent } from "./client.ts";
import type { ClientOptions, Outcome, Person, Sheet } from "./client.ts";
import { assertNoCardNumber } from "./payment.ts";
import type { PaymentHandler } from "./payment.ts";

export type UcpOptions = ClientOptions & { ucpAgentProfile: string };

interface FulfillmentMethod {
  id: string;
  type: string;
  line_item_ids: string[];
  selected_destination_id?: string | null;
  destinations?: Record<string, unknown>[];
  groups?: { id: string; selected_option_id?: string | null; options?: { id: string; totals?: Total[] }[] }[];
}

interface Total {
  type: string;
  amount: number;
  display_text?: string;
}

/** The parts of a UCP checkout this client reads (UCP 2026-08-25). */
interface Checkout {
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

const TOTAL_LABELS: Record<string, string> = {
  subtotal: "Subtotal",
  items_discount: "Item discount",
  discount: "Discount",
  fulfillment: "Delivery",
  tax: "Tax",
  fee: "Fee",
};
const MAX_ROUNDS = 6;
/** Shops allow longer product titles than the 120 characters used elsewhere. */
const MAX_TITLE = 300;

export function safeText(value: unknown, max = 120): string {
  const res = validateSafeString(value as string, max);
  if (!res.ok) throw new TriggerError(res.code, `Unsafe text from the shop: ${res.reason}`);
  return res.normalized;
}

/** Finds the shop's REST checkout, and whether it can also look up products. */
async function findShop(origin: string, opts: UcpOptions): Promise<{ endpoint: string; hasCatalog: boolean } | null> {
  const { res } = await safeFetch(`${origin}/.well-known/ucp`, { headers: { Accept: "application/json" } }, opts);
  if (!res.ok) return null;
  const profile = parseStrictJson<{ ucp?: Record<string, Record<string, { transport?: string; endpoint?: string }[]>> }>(
    await readLimited(res),
  );
  if (!profile.ucp?.capabilities?.["dev.ucp.shopping.checkout"]) return null;
  const rest = profile.ucp.services?.["dev.ucp.shopping"]?.find((service) => service.transport === "rest");
  if (!rest?.endpoint) return null;
  return {
    endpoint: validateFetchUrl(rest.endpoint, opts).href.replace(/\/$/, ""),
    hasCatalog: Boolean(profile.ucp.capabilities["dev.ucp.shopping.catalog.lookup"]),
  };
}

class UcpHttpError extends TriggerError {
  readonly status: number;
  constructor(status: number) {
    super("ERR_UCP", `The shop's checkout returned ${status}`);
    this.status = status;
  }
}

async function call(method: "GET" | "POST" | "PUT", url: string, body: unknown, opts: UcpOptions, key = crypto.randomUUID()): Promise<Checkout> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "UCP-Agent": `profile="${opts.ucpAgentProfile}"`,
    ...(method === "GET" ? {} : { "Content-Type": "application/json", "Idempotency-Key": key }),
  };
  const { res } = await safeFetch(url, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }, opts);
  const text = await readLimited(res);
  if (!res.ok) throw new UcpHttpError(res.status);
  return parseStrictJson<Checkout>(text);
}

/** Checks that the checkout is for exactly these items and returns its one total. */
function readTotal(checkout: Checkout, items: ResolvedItem[]): number {
  const key = (id: string, quantity: number) => `${quantity} x ${id}`;
  const wanted = items.map((item) => key(item.id, item.quantity)).sort();
  const got = (checkout.line_items ?? []).filter((line) => !line.parent_id).map((line) => key(line.item?.id, line.quantity)).sort();
  if (JSON.stringify(wanted) !== JSON.stringify(got)) {
    throw new TriggerError("ERR_CHECKOUT_MISMATCH", "The shop's checkout has different items from the ones you asked for");
  }
  const totals = (checkout.totals ?? []).filter((entry) => entry.type === "total");
  if (totals.length !== 1) throw new TriggerError("ERR_CHECKOUT_MISMATCH", "The shop's checkout has no single total");
  const sum = checkout.totals.reduce((acc, entry) => (entry.type === "total" ? acc : acc + entry.amount), 0);
  if (sum !== totals[0].amount) throw new TriggerError("ERR_CHECKOUT_MISMATCH", "The shop's prices don't add up to its total");
  return totals[0].amount;
}

/** Everything one purchase needs, so the steps below don't pass it around piece by piece. */
interface Purchase {
  task: Task;
  person: Person;
  opts: UcpOptions;
  items: ResolvedItem[];
  sessionUrl: string;
}

/** The name can be saved under either field, and the address covers the ZIP code. */
const sharedFields = (shares: Sheet["shares"] = []) =>
  shares.flatMap(({ field }) => (field === "postal_address" ? [field, "postal_code"] : /_name$/.test(field) ? ["full_name", "recipient_name"] : [field]));

function checkoutSheet(checkout: Checkout, { items, task, person, opts }: Purchase, payment: Partial<Sheet> & { paidWith: string }): Sheet {
  const { currency } = checkout;
  const { paidWith, ...rest } = payment;
  const amount = readTotal(checkout, items);
  // The checkout's title may be the product's alone, so the options that were chosen are always added.
  const options = (id: string) => items.find((item) => item.id === id)?.options.map((text) => ` · ${text}`).join("") ?? "";
  return {
    ...baseSheet(task, person),
    notShared: notShared(person, sharedFields(rest.shares), true, opts),
    ...rest,
    lines: [
      ...checkout.line_items.map((line) => ({
        label: `${line.parent_id ? "Includes " : ""}${line.quantity} x ${safeText(line.item.title, MAX_TITLE)}${options(line.item.id)}`,
        amount: "",
      })),
      ...checkout.totals
        .filter((entry) => entry.type !== "total")
        .map((entry) => ({
          label: safeText(entry.display_text ?? TOTAL_LABELS[entry.type] ?? entry.type),
          amount: formatMoney({ amount: entry.amount, currency }),
        })),
    ],
    price: { upTo: false, amount, currency, text: formatMoney({ amount, currency }), paidWith },
  };
}

/** An order exists from here on, so nothing below may throw or suggest that nothing was bought. */
function orderPlaced(checkout: Checkout, approved: Sheet, { items, opts }: Purchase): Outcome {
  const outcome: Outcome = { status: "done", message: "" };
  try {
    outcome.reference = safeText(checkout.order?.id);
    outcome.url = validateFetchUrl(checkout.order?.permalink_url as string, opts).href;
    const paid = { amount: readTotal(checkout, items), currency: checkout.currency };
    const more = paid.currency !== approved.price?.currency || paid.amount > (approved.price?.amount ?? 0);
    outcome.message = more
      ? `Order placed for ${formatMoney(paid)}, not the ${approved.price?.text} you approved here. Check it with the shop.`
      : `Order placed for ${formatMoney(paid)}.`;
  } catch {
    outcome.message = "Order placed, but the shop's confirmation doesn't match what you approved. Check it with the shop.";
  }
  return outcome;
}

/** Reads the checkout until `isFinal` says stop, or time runs out. A failed read is tried again. */
async function poll(checkout: Checkout, isFinal: (status: string) => boolean, { opts, sessionUrl }: Purchase): Promise<Checkout> {
  let latest = checkout;
  for (let i = 0; i < (opts.pollLimit ?? 150) && !isFinal(latest.status); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 2000));
    latest = await call("GET", sessionUrl, null, opts).catch(() => latest);
  }
  return latest;
}

const CANCELLED: Outcome = { status: "cancelled", message: "The checkout was cancelled." };
const ended = (status: string) => status === "completed" || status === "canceled";

/** The fallback: the person finishes on the shop's own page. */
async function finishOnShopPage(checkout: Checkout, approved: Sheet, purchase: Purchase): Promise<Outcome> {
  if (!checkout.continue_url) {
    return { status: "failed", message: "The shop couldn't take this order here, and gave no page to finish it on." };
  }
  const url = validateFetchUrl(checkout.continue_url, purchase.opts).href;
  await purchase.person.openUrl(url);
  const latest = await poll(checkout, ended, purchase);
  if (latest.status === "canceled") return CANCELLED;
  if (latest.status === "completed") return orderPlaced(latest, approved, purchase);
  return { status: "handed_off", message: "Finish paying on the shop's page.", url };
}

/**
 * Asks before leaving the app for a page the person hasn't seen on a sheet. The shop picks this address, and it can be
 * on any domain.
 */
async function mayOpen(checkout: Checkout, why: string, { task, person, opts }: Purchase): Promise<boolean> {
  const { href } = validateFetchUrl(checkout.continue_url as string, opts);
  return (await person.approve({ ...baseSheet(task, person), opensPage: { url: href, why } })).approved;
}

const DETAILS_SENT = "The shop already has your order details.";

/** From in-app payment to the shop's page. Used only when it's clear that nothing has been paid. */
async function switchToShopPage(checkout: Checkout, approved: Sheet, purchase: Purchase): Promise<Outcome> {
  const why = "Your order couldn't be finished in this app. Nothing has been paid. You can finish it on this page.";
  if (checkout.continue_url && !(await mayOpen(checkout, why, purchase))) return decline(purchase, `Nothing was bought. ${DETAILS_SENT}`);
  return finishOnShopPage(checkout, approved, purchase);
}

async function decline({ opts, sessionUrl }: Purchase, message: string): Promise<Outcome> {
  await call("POST", `${sessionUrl}/cancel`, null, opts).catch(() => {});
  return { status: "cancelled", message };
}

/** Approve, read the price again, then open the shop's page to pay. */
async function payOnShopPage(first: Checkout, purchase: Purchase): Promise<Outcome> {
  const { person, opts, sessionUrl } = purchase;
  let checkout = first;
  let approved: Sheet | null = null;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (checkout.status === "canceled") return CANCELLED;
    if (!checkout.continue_url) throw new TriggerError("ERR_UCP", "The shop's checkout no longer has a page to pay on");
    const finishesOn = validateFetchUrl(checkout.continue_url, opts).host;
    const sheet = checkoutSheet(checkout, purchase, { finishesOn, paidWith: "Chosen at the shop's checkout" });
    if (approved && !needsNewApproval(approved, sheet)) return finishOnShopPage(checkout, approved, purchase);
    if (!(await person.approve(sheet)).approved) return decline(purchase, "Nothing was bought.");
    approved = sheet;
    checkout = await call("GET", sessionUrl, null, opts);
  }
  throw new TriggerError("ERR_TOO_MANY_CHANGES", "The price kept changing, so nothing was bought");
}

interface Delivery {
  shares: Sheet["shares"];
  buyer: { first_name: string; last_name: string; email: string };
  destination?: Record<string, string>;
}

/** What the shop needs to fulfil the order. Null when the app doesn't hold it all, so the shop's page has to ask. */
function deliveryFor(checkout: Checkout, person: Person): Delivery | null {
  const name = person.details.recipient_name ?? person.details.full_name;
  const { email } = person.details;
  if (!name || !email) return null;
  const words = name.trim().split(/\s+/);
  const last_name = words.length > 1 ? (words.pop() as string) : "";
  const buyer = { first_name: words.join(" "), last_name, email };
  const emailShare = { field: "email", label: "Email", value: email, reason: "For the shop's order confirmation" };

  const ships = checkout.fulfillment || checkout.ucp?.capabilities?.["dev.ucp.shopping.fulfillment"];
  if (!ships) {
    return { buyer, shares: [{ field: "full_name", label: "Name", value: name, reason: "For the order" }, emailShare] };
  }
  const methods = checkout.fulfillment?.methods ?? [];
  const address = person.address;
  // Collecting from a shop, or several parcels sent different ways, needs choices this client doesn't offer.
  if (!address || methods.length > 1 || (methods[0] && methods[0].type !== "shipping")) return null;
  const { extended_address: unit, street_address: street, address_locality: city, address_region: region, postal_code: zip } = address;
  return {
    buyer,
    destination: { ...address, first_name: buyer.first_name, last_name },
    shares: [
      { field: "recipient_name", label: "Name", value: name, reason: "For the delivery label" },
      {
        field: "postal_address",
        label: "Address",
        value: [street, unit, city, [region, zip].filter(Boolean).join(" "), address.address_country].filter(Boolean).join(", "),
        reason: "To deliver your order",
      },
      emailShare,
    ],
  };
}

/** Sends the approved details, then picks the cheapest delivery option if the shop leaves it open. */
async function sendDetails(first: Checkout, delivery: Delivery, { opts, sessionUrl }: Purchase): Promise<Checkout> {
  const body = (checkout: Checkout, methods?: object[]) => ({
    buyer: delivery.buyer,
    line_items: checkout.line_items.filter((line) => !line.parent_id).map(({ id, item, quantity }) => ({ id, item: { id: item.id }, quantity })),
    ...(methods ? { fulfillment: { methods } } : {}),
  });
  if (!delivery.destination) return call("PUT", sessionUrl, body(first), opts);

  const existing = first.fulfillment?.methods?.[0];
  const checkout = await call("PUT", sessionUrl, body(first, [
    {
      ...(existing ? { id: existing.id } : {}),
      type: "shipping",
      line_item_ids: first.line_items.map((line) => line.id),
      destinations: [delivery.destination],
    },
  ]), opts);

  const method = checkout.fulfillment?.methods?.[0];
  if (!method?.groups?.some((group) => !group.selected_option_id && group.options?.length)) return checkout;
  const cost = (option: { totals?: Total[] }) => option.totals?.find((entry) => entry.type === "total")?.amount ?? Infinity;
  return call("PUT", sessionUrl, body(checkout, [
    {
      id: method.id,
      type: "shipping",
      line_item_ids: method.line_item_ids,
      selected_destination_id: method.selected_destination_id ?? method.destinations?.[0]?.id,
      destinations: method.destinations,
      groups: method.groups.map((group) => ({
        id: group.id,
        selected_option_id: group.selected_option_id ?? [...(group.options ?? [])].sort((a, b) => cost(a) - cost(b))[0]?.id,
      })),
    },
  ]), opts);
}

/** Reads the checkout a few times, waiting longer each time, until its status moves on. Null if no read worked. */
async function settle(before: string, { opts, sessionUrl }: Purchase): Promise<Checkout | null> {
  let latest: Checkout | null = null;
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, (opts.pollMs ?? 2000) * 2 ** i));
    latest = (await call("GET", sessionUrl, null, opts).catch(() => null)) ?? latest;
    if (latest && latest.status !== before) break;
  }
  return latest;
}

/** Answers that mean "busy" or "already working on it", not "no". */
const NOT_A_REFUSAL = [408, 409, 425, 429];

/**
 * Places the order. Once this request is sent, a missing answer leaves it unclear whether the shop took it, so UCP
 * says to read the checkout first, and to repeat only the identical request with the same key. Null means it's still
 * unclear. The person must then not be sent anywhere to pay, because the first request may still be going through.
 */
async function complete(checkout: Checkout, payment: object, purchase: Purchase): Promise<Checkout | null> {
  const { opts, sessionUrl } = purchase;
  const key = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await call("POST", `${sessionUrl}/complete`, { payment }, opts, key);
    } catch (err) {
      // Only a plain "no" to the very first request proves that nothing is under way.
      if (attempt === 0 && err instanceof UcpHttpError && err.status < 500 && !NOT_A_REFUSAL.includes(err.status)) {
        return call("GET", sessionUrl, null, opts).catch(() => checkout);
      }
    }
    const latest = await settle(checkout.status, purchase);
    if (latest && latest.status !== checkout.status) return latest;
  }
  return null;
}

/** The main path: one approval on the sheet places the order and pays, without leaving the app. */
const payInApp = (first: Checkout, handler: PaymentHandler, delivery: Delivery, purchase: Purchase): Promise<Outcome> =>
  tellIfSent(purchase.task.issuer_name, (sent) => payRounds(first, handler, delivery, purchase, sent));

async function payRounds(
  first: Checkout,
  handler: PaymentHandler,
  delivery: Delivery,
  purchase: Purchase,
  sent: { details: boolean },
): Promise<Outcome> {
  const { task, person } = purchase;
  let checkout = first;
  let approved: Sheet | null = null;
  const cancelled = (): Outcome => (sent.details ? { ...CANCELLED, message: `${CANCELLED.message} ${DETAILS_SENT}` } : CANCELLED);

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (checkout.status === "canceled") return cancelled();
    const sheet = checkoutSheet(checkout, purchase, { paidWith: handler.label, shares: delivery.shares, placesOrder: true });
    if (!approved || needsNewApproval(approved, sheet)) {
      if (!(await person.approve(sheet)).approved) {
        return decline(purchase, sent.details ? `Nothing was bought. ${DETAILS_SENT}` : "Nothing was bought.");
      }
      approved = sheet;
    }
    if (!sent.details) {
      sent.details = true;
      try {
        checkout = await sendDetails(checkout, delivery, purchase);
      } catch {
        return { status: "failed", message: "Nothing was bought, because the shop didn't accept your details. It may already have them." };
      }
      continue; // The final address can change tax and delivery, so the price is compared again.
    }
    const offered = checkout.ucp?.payment_handlers?.[handler.name]?.[0];
    if (checkout.status !== "ready_for_complete" || !offered) return switchToShopPage(checkout, approved, purchase);

    const { amount, currency } = sheet.price as { amount: number; currency: string };
    const instrument = await handler.pay({ shop: task.issuer, checkoutId: checkout.id, amount, currency, config: offered.config }).catch(() => null);
    if (instrument === null) return switchToShopPage(checkout, approved, purchase); // The provider can't be reached.
    if (!instrument) return decline(purchase, `The payment wasn't approved, so nothing was bought. ${DETAILS_SENT}`);
    assertNoCardNumber(instrument);

    const unclear: Outcome = {
      status: "unknown",
      message: `${task.issuer_name} hasn't confirmed the order. Check your email or ask the shop before trying again.`,
    };
    const payment = { instruments: [{ ...instrument, id: `pi_${crypto.randomUUID()}`, handler_id: offered.id, selected: true }] };
    const answer = await complete(checkout, payment, purchase);
    if (!answer) return unclear;
    checkout = await poll(answer, (status) => status !== "complete_in_progress", purchase);

    if (checkout.status === "completed") return orderPlaced(checkout, approved, purchase);
    if (checkout.status === "complete_in_progress") return unclear;
    if (checkout.status === "requires_escalation" && checkout.continue_url) {
      // For example, the bank wants to check it's really them. Afterwards the shop may ask for the payment again.
      const why = "Your order isn't finished yet. The shop or your bank needs you to do something on this page.";
      if (!(await mayOpen(checkout, why, purchase))) {
        const stopped = await call("POST", `${purchase.sessionUrl}/cancel`, null, purchase.opts).catch(() => null);
        return stopped?.status === "canceled" ? cancelled() : unclear;
      }
      await person.openUrl(validateFetchUrl(checkout.continue_url, purchase.opts).href);
      checkout = await poll(checkout, (status) => status !== "requires_escalation" && status !== "complete_in_progress", purchase);
      if (checkout.status === "completed") return orderPlaced(checkout, approved, purchase);
      if (checkout.status === "ready_for_complete") continue;
      if (checkout.status === "canceled") return cancelled();
      return { status: "handed_off", message: "Finish the order on the shop's page.", url: checkout.continue_url };
    }
    if (checkout.status === "canceled") return cancelled();
    let next: Sheet;
    try {
      next = checkoutSheet(checkout, purchase, { paidWith: handler.label, shares: delivery.shares, placesOrder: true });
    } catch {
      return unclear; // The payment request went out, and the answer makes no sense.
    }
    // Same terms but no order, so the payment itself didn't go through.
    if (!needsNewApproval(approved, next)) return switchToShopPage(checkout, approved, purchase);
  }
  throw new TriggerError("ERR_TOO_MANY_CHANGES", "The order kept changing, so nothing was bought");
}

type Prepared =
  | { purchase: Purchase; checkout: Checkout; handler?: PaymentHandler; delivery: Delivery | null }
  | { stopped: true };

/** Everything up to the first sheet. Sends the shop nothing but the items, the chosen options and an allowed ZIP code. */
async function prepare(task: Task, person: Person, opts: UcpOptions): Promise<Prepared | null> {
  const shop = await findShop(task.issuer, opts);
  if (!shop) return null;
  const { endpoint } = shop;
  const items = await resolveItems(task, shop, person, opts);
  if (items === "none") return null;
  if (items === "stopped") return { stopped: true };

  const zip = person.address?.postal_code ?? person.details.postal_code;
  const shareZip = Boolean(zip) && (await person.mayShareZip?.(askerOf(task, person))) === true;
  const body = {
    line_items: items.map(({ id, quantity }) => ({ item: { id }, quantity })),
    ...(shareZip ? { context: { postal_code: zip } } : {}),
  };
  const checkout = await call("POST", `${endpoint}/checkout-sessions`, body, opts);
  const purchase: Purchase = { task, person, opts, items, sessionUrl: `${endpoint}/checkout-sessions/${encodeURIComponent(checkout.id)}` };
  checkoutSheet(checkout, purchase, { paidWith: "" }); // Fails here, before anyone approves, if it can't be shown safely.

  // The shop filters its handlers for this order, so the list in the checkout counts, not the one in its profile.
  const handler = opts.paymentHandlers?.find((item) => checkout.ucp?.payment_handlers?.[item.name]?.length);
  return { purchase, checkout, handler, delivery: deliveryFor(checkout, person) };
}

/** Buys through the shop's UCP checkout. Returns null when this client can't, so the shop's own page should open. */
export async function runUcpCheckout(task: Task, person: Person, opts: UcpOptions): Promise<Outcome | null> {
  let ready: Prepared | null;
  try {
    ready = await prepare(task, person, opts);
  } catch (err) {
    // A wrong pick is this app's own mistake. Anything else is the shop's, and its page may still work.
    if (err instanceof TriggerError && err.code === "ERR_INVALID_CHOICE") throw err;
    return null;
  }
  if (!ready) return null;
  if ("stopped" in ready) return { status: "cancelled", message: "Nothing was bought." };
  const { purchase, checkout, handler, delivery } = ready;
  if (handler && delivery && checkout.status !== "requires_escalation") return payInApp(checkout, handler, delivery, purchase);
  return checkout.continue_url ? payOnShopPage(checkout, purchase) : null;
}
