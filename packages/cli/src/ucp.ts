import crypto from "node:crypto";
import { formatMoney, parseStrictJson, TriggerError, readLimited, safeFetch, validateFetchUrl, validateSafeString } from "@universaltrigger/core";
import type { Task } from "@universaltrigger/core";
import { resolveItems } from "./catalog.ts";
import type { ResolvedItem } from "./catalog.ts";
import { baseSheet, needsNewApproval } from "./client.ts";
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
  line_items: { id: string; item: { id: string; title: string }; quantity: number }[];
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
  const got = (checkout.line_items ?? []).map((line) => key(line.item?.id, line.quantity)).sort();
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

function checkoutSheet(checkout: Checkout, { items, task, person }: Purchase, payment: Partial<Sheet> & { paidWith: string }): Sheet {
  const { currency } = checkout;
  const { paidWith, ...rest } = payment;
  const amount = readTotal(checkout, items);
  // The checkout's title may be the product's alone, so the options that were chosen are always added.
  const options = (id: string) => items.find((item) => item.id === id)?.options.map((text) => ` · ${text}`).join("") ?? "";
  return {
    ...baseSheet(task, person),
    ...rest,
    lines: [
      ...checkout.line_items.map((line) => ({ label: `${line.quantity} x ${safeText(line.item.title)}${options(line.item.id)}`, amount: "" })),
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
    line_items: checkout.line_items.map(({ id, item, quantity }) => ({ id, item: { id: item.id }, quantity })),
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

/**
 * Places the order. Once this request is sent, any error leaves it unclear whether the shop took it, so UCP says
 * to read the checkout first, and to repeat only the identical request with the same key. Null means still unclear.
 */
async function complete(checkout: Checkout, payment: object, { opts, sessionUrl }: Purchase): Promise<Checkout | null> {
  const key = crypto.randomUUID();
  let refused = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await call("POST", `${sessionUrl}/complete`, { payment }, opts, key);
    } catch (err) {
      refused = err instanceof UcpHttpError && err.status < 500;
    }
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 2000));
      const latest = await call("GET", sessionUrl, null, opts).catch(() => null);
      if (!latest) continue;
      if (latest.status !== checkout.status || refused) return latest;
      break;
    }
    if (refused) return null;
  }
  return null;
}

/** The main path: one approval on the sheet places the order and pays, without leaving the app. */
async function payInApp(first: Checkout, handler: PaymentHandler, delivery: Delivery, purchase: Purchase): Promise<Outcome> {
  const { task, person } = purchase;
  let checkout = first;
  let approved: Sheet | null = null;
  let detailsSent = false;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (checkout.status === "canceled") return CANCELLED;
    const sheet = checkoutSheet(checkout, purchase, { paidWith: handler.label, shares: delivery.shares, placesOrder: true });
    if (!approved || needsNewApproval(approved, sheet)) {
      if (!(await person.approve(sheet)).approved) {
        return decline(purchase, detailsSent ? "Nothing was bought. The shop already has your order details." : "Nothing was bought.");
      }
      approved = sheet;
    }
    if (!detailsSent) {
      checkout = await sendDetails(checkout, delivery, purchase);
      detailsSent = true;
      continue; // The final address can change tax and delivery, so the price is compared again.
    }
    const offered = checkout.ucp?.payment_handlers?.[handler.name]?.[0];
    if (checkout.status !== "ready_for_complete" || !offered) return finishOnShopPage(checkout, approved, purchase);

    const { amount, currency } = sheet.price as { amount: number; currency: string };
    const instrument = await handler.pay({ shop: task.issuer, checkoutId: checkout.id, amount, currency, config: offered.config }).catch(() => null);
    if (instrument === null) return finishOnShopPage(checkout, approved, purchase); // The provider can't be reached.
    if (!instrument) return decline(purchase, "The payment wasn't approved, so nothing was bought.");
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
      await person.openUrl(validateFetchUrl(checkout.continue_url, purchase.opts).href);
      checkout = await poll(checkout, (status) => status !== "requires_escalation" && status !== "complete_in_progress", purchase);
      if (checkout.status === "completed") return orderPlaced(checkout, approved, purchase);
      if (checkout.status === "ready_for_complete") continue;
      if (checkout.status === "canceled") return CANCELLED;
      return { status: "handed_off", message: "Finish the order on the shop's page.", url: checkout.continue_url };
    }
    if (checkout.status === "canceled") return CANCELLED;
    const next = checkoutSheet(checkout, purchase, { paidWith: handler.label, shares: delivery.shares, placesOrder: true });
    // Same terms but no order, so the payment itself didn't go through.
    if (!needsNewApproval(approved, next)) return finishOnShopPage(checkout, approved, purchase);
  }
  throw new TriggerError("ERR_TOO_MANY_CHANGES", "The order kept changing, so nothing was bought");
}

/** Buys through the shop's UCP checkout. Returns null when the shop has none this client can use. */
export async function runUcpCheckout(task: Task, person: Person, opts: UcpOptions): Promise<Outcome | null> {
  if (task.action.type !== "ucp") return null;
  const shop = await findShop(task.issuer, opts);
  if (!shop) return null;
  const { endpoint } = shop;
  const items = await resolveItems(task, shop, person, opts);
  if (items === "none") return null;
  if (items === "stopped") return { status: "cancelled", message: "Nothing was bought." };

  const zip = person.address?.postal_code ?? person.details.postal_code;
  const shareZip = Boolean(zip) && (await person.mayShareZip?.(task.issuer_name)) === true;
  const body = {
    line_items: items.map(({ id, quantity }) => ({ item: { id }, quantity })),
    ...(shareZip ? { context: { postal_code: zip } } : {}),
  };
  const checkout = await call("POST", `${endpoint}/checkout-sessions`, body, opts);
  const purchase: Purchase = { task, person, opts, items, sessionUrl: `${endpoint}/checkout-sessions/${encodeURIComponent(checkout.id)}` };

  // The shop filters its handlers for this order, so the list in the checkout counts, not the one in its profile.
  const handler = opts.paymentHandlers?.find((item) => checkout.ucp?.payment_handlers?.[item.name]?.length);
  const delivery = deliveryFor(checkout, person);
  if (handler && delivery && checkout.status !== "requires_escalation") return payInApp(checkout, handler, delivery, purchase);
  return checkout.continue_url ? payOnShopPage(checkout, purchase) : null;
}
