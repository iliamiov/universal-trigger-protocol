import type http from "node:http";
import { parseStrictJson, signTask, TASK_MEDIA_TYPE } from "@universaltrigger/core";
import type { Task } from "@universaltrigger/core";
import { createIssuer, escapeHtml, HttpError, newId, now, page, send, sendHtml, sendJson, wantsTask } from "./issuer.ts";
import type { Handler, Request } from "./issuer.ts";
import { qrSvg } from "./qr.ts";

const UCP_VERSION = "2026-08-25";
const NAME = "Solaris Running";
const PRODUCT = { id: "trail-runner-pro", title: "Trail Runner Pro", price: 14800 };
const OPTIONS = { Size: ["9", "10", "10.5", "11"], Color: ["Slate", "Moss"] };
const VARIANTS = OPTIONS.Size.flatMap((size) =>
  OPTIONS.Color.map((color) => ({
    id: `trail-runner-pro-${size}-${color.toLowerCase()}`,
    options: { Size: size, Color: color } as Record<string, string>,
    available: !(size === "10.5" && color === "Slate"), // One variant is out of stock.
  })),
);

/** UCP Get Product: narrows the variants to a selection, dropping the least preferred options if nothing matches. */
function productView(id: string, asked: { name: string; label: string }[] = [], preferences: string[] = []) {
  const byId = VARIANTS.find((variant) => variant.id === id);
  if (id !== PRODUCT.id && !byId) return null;
  const matching = (selected: Record<string, string>) =>
    VARIANTS.filter((variant) => Object.entries(selected).every(([name, label]) => variant.options[name] === label));

  // Without a selection, the shop answers for its featured variant, as UCP asks. It doesn't list every variant.
  let selected: Record<string, string> = byId?.options ?? VARIANTS[0].options;
  if (!byId && asked.length > 0) {
    selected = Object.fromEntries(asked.map(({ name, label }) => [name, label]));
    const order = [...preferences.filter((name) => name in selected), ...Object.keys(selected).filter((name) => !preferences.includes(name))];
    while (matching(selected).length === 0) delete selected[order.pop() as string];
  }
  const price = { amount: PRODUCT.price, currency: "USD" };
  return {
    id: PRODUCT.id,
    title: PRODUCT.title,
    description: { plain: "A made-up trail shoe." },
    price_range: { min: price, max: price },
    options: Object.entries(OPTIONS).map(([name, labels]) => ({
      name,
      values: labels.map((label) => {
        const found = matching({ ...selected, [name]: label });
        return { label, available: found.some((variant) => variant.available), exists: found.length > 0 };
      }),
    })),
    selected: Object.entries(selected).map(([name, label]) => ({ name, label })),
    variants: matching(selected).map((variant) => ({
      id: variant.id,
      title: Object.values(variant.options).join(" / "),
      description: { plain: Object.values(variant.options).join(" / ") },
      price,
      availability: { available: variant.available, status: variant.available ? "in_stock" : "out_of_stock" },
      options: Object.entries(variant.options).map(([name, label]) => ({ name, label })),
    })),
  };
}

interface Checkout {
  id: string;
  variantId: string;
  quantity: number;
  zip?: string;
  email?: string;
  address?: Record<string, string>;
  /** "charging" while a payment is under way. Nothing else may touch the checkout until it ends. */
  status: "open" | "charging" | "completed" | "canceled";
  orderId?: string;
  problem?: string;
}

interface CheckoutRequest {
  line_items?: { id?: string; item?: { id?: string }; quantity?: number }[];
  context?: { postal_code?: string };
  buyer?: { email?: string };
  fulfillment?: { methods?: { type?: string; destinations?: Record<string, string>[] }[] };
  payment?: { instruments?: { handler_id?: string; credential?: { token?: string } }[] };
}

const HANDLER = { id: "mock_pay_1", version: UCP_VERSION, available_instruments: [{ type: "card" }], config: { environment: "MOCK" } };
const TAX_RATE = 0.0875;
const DELIVERY = { id: "standard", title: "Standard delivery, 3 to 5 days", totals: [{ type: "total", amount: 0 }] };

/**
 * A stand-in for a shop's UCP catalog and checkout. It covers only the calls the client makes. With `mockPayUrl` it
 * takes Mock Pay tokens in the app. Without it, buyers pay on the shop's page.
 */
export function shop(origin: string, { mockPayUrl }: { mockPayUrl?: string } = {}): Handler {
  const issuer = createIssuer(origin);
  const checkouts = new Map<string, Checkout>();
  /** Answers already given, so a repeated request with the same key can't place a second order. */
  const answers = new Map<string, { body: string; view: Promise<unknown> }>();
  const handlers = mockPayUrl ? { "com.example.mock_pay": [HANDLER] } : {};

  const view = (checkout: Checkout) => {
    const subtotal = PRODUCT.price * checkout.quantity;
    const place = checkout.address?.postal_code ?? checkout.zip;
    const tax = place ? Math.round(subtotal * TAX_RATE) : 0;
    const totals = [
      { type: "subtotal", amount: subtotal },
      ...(place ? [{ type: "fulfillment", display_text: DELIVERY.title, amount: 0 }, { type: "tax", amount: tax }] : []),
      { type: "total", amount: subtotal + tax },
    ];
    const missing = [
      ...(checkout.email ? [] : [["$.buyer.email", "An email address is needed for the order confirmation."]]),
      ...(checkout.address ? [] : [["$.fulfillment", "A delivery address is needed."]]),
      ...(checkout.problem ? [["$.payment", checkout.problem]] : []),
    ].map(([path, content]) => ({ type: "error", code: path === "$.payment" ? "payment_failed" : "missing", path, content, severity: "recoverable" }));
    return {
      ucp: {
        version: UCP_VERSION,
        capabilities: {
          "dev.ucp.shopping.checkout": [{ version: UCP_VERSION }],
          "dev.ucp.shopping.fulfillment": [{ version: UCP_VERSION }],
        },
        payment_handlers: handlers,
      },
      id: checkout.id,
      status:
        checkout.status === "open" ? (checkout.email && checkout.address ? "ready_for_complete" : "incomplete")
        : checkout.status === "charging" ? "complete_in_progress"
        : checkout.status,
      currency: "USD",
      line_items: [
        {
          id: "li_1",
          item: { id: checkout.variantId, title: PRODUCT.title, price: PRODUCT.price },
          quantity: checkout.quantity,
          totals: [{ type: "subtotal", amount: subtotal }, { type: "total", amount: subtotal }],
        },
      ],
      totals,
      ...(checkout.address
        ? {
            fulfillment: {
              methods: [
                {
                  id: "shipping_1",
                  type: "shipping",
                  line_item_ids: ["li_1"],
                  selected_destination_id: "dest_1",
                  destinations: [{ ...checkout.address, type: "shipping_address", id: "dest_1" }],
                  groups: [{ id: "package_1", line_item_ids: ["li_1"], selected_option_id: DELIVERY.id, options: [DELIVERY] }],
                },
              ],
            },
          }
        : {}),
      ...(checkout.status === "open" && missing.length > 0 ? { messages: missing } : {}),
      links: [{ type: "terms_of_service", url: `${origin}/terms` }],
      ...(checkout.status === "open" ? { continue_url: `${origin}/pay/${checkout.id}` } : {}),
      ...(checkout.orderId ? { order: { id: checkout.orderId, permalink_url: `${origin}/orders/${checkout.orderId}` } } : {}),
    };
  };
  const totalOf = (checkout: Checkout) => view(checkout).totals.at(-1)?.amount ?? 0;

  const find = (id: string): Checkout => {
    const checkout = checkouts.get(id);
    if (!checkout) throw new HttpError(404, "No such checkout");
    return checkout;
  };

  const placeOrder = (checkout: Checkout) => {
    checkout.status = "completed";
    checkout.orderId = newId("ord");
    delete checkout.problem;
  };

  const complete = async (checkout: Checkout, body: CheckoutRequest) => {
    const instruments = body.payment?.instruments ?? [];
    if (view(checkout).status !== "ready_for_complete") return;
    if (!mockPayUrl || instruments.length !== 1 || instruments[0].handler_id !== HANDLER.id) {
      checkout.problem = "This payment method isn't accepted.";
      return;
    }
    const charge = { token: instruments[0].credential?.token, shop: origin, checkoutId: checkout.id, amount: totalOf(checkout), currency: "USD" };
    checkout.status = "charging"; // Set before waiting, so a second request can't start a second charge.
    const paid = await fetch(`${mockPayUrl}/charges`, { method: "POST", body: JSON.stringify(charge) }).then((res) => res.ok, () => false);
    if (paid) return placeOrder(checkout);
    checkout.status = "open";
    checkout.problem = "The payment was declined.";
  };

  const checkoutApi = async (req: Request, res: http.ServerResponse) => {
    if (!req.headers["ucp-agent"]) throw new HttpError(400, "UCP-Agent is missing");
    const [id, action] = req.path.slice("/ucp/checkout-sessions".length).split("/").filter(Boolean);
    if (req.method === "GET") return sendJson(res, 200, view(find(id)));

    if (!req.headers["idempotency-key"]) throw new HttpError(400, "Idempotency-Key is missing");
    const key = `${req.path} ${String(req.headers["idempotency-key"])}`;
    const before = answers.get(key);
    if (before && before.body !== req.body) throw new HttpError(409, "This key was used for a different request");
    if (before) return sendJson(res, id ? 200 : 201, await before.view);
    // Remembered before any waiting, so a repeat that arrives early shares this answer instead of starting again.
    const answer = change(req, id, action);
    answers.set(key, { body: req.body, view: answer });
    answer.catch(() => answers.delete(key));
    return sendJson(res, id ? 200 : 201, await answer);
  };

  const change = async (req: Request, id: string | undefined, action: string | undefined) => {
    const body = parseStrictJson<CheckoutRequest>(req.body);

    let checkout: Checkout;
    if (!id && req.method === "POST") {
      const line = body.line_items?.[0];
      const variant = VARIANTS.find((item) => item.id === line?.item?.id && item.available);
      if (body.line_items?.length !== 1 || !line || !variant || !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1) {
        throw new HttpError(400, "Unknown or unavailable item");
      }
      checkout = { id: newId("chk"), variantId: variant.id, quantity: line.quantity as number, zip: body.context?.postal_code, status: "open" };
      checkouts.set(checkout.id, checkout);
    } else {
      checkout = find(id ?? "");
      if (checkout.status !== "open") throw new HttpError(409, "This checkout is closed, or a payment is under way");
      if (req.method === "PUT" && !action) {
        checkout.email = body.buyer?.email;
        checkout.address = body.fulfillment?.methods?.[0]?.destinations?.[0];
      } else if (req.method === "POST" && action === "complete") {
        await complete(checkout, body);
      } else if (req.method === "POST" && action === "cancel") {
        checkout.status = "canceled";
      } else {
        throw new HttpError(404, "Not found");
      }
    }
    return view(checkout);
  };

  return (req, res) => {
    if (req.path === "/.well-known/universaltrigger.json") return sendJson(res, 200, issuer.metadata);
    if (req.path === "/.well-known/ucp") {
      return sendJson(res, 200, {
        ucp: {
          version: UCP_VERSION,
          services: { "dev.ucp.shopping": [{ version: UCP_VERSION, transport: "rest", endpoint: `${origin}/ucp` }] },
          capabilities: {
            "dev.ucp.shopping.checkout": [
              { version: UCP_VERSION, schema: `https://ucp.dev/${UCP_VERSION}/schemas/shopping/checkout.json` },
            ],
            "dev.ucp.shopping.catalog.lookup": [
              { version: UCP_VERSION, schema: `https://ucp.dev/${UCP_VERSION}/schemas/shopping/catalog_lookup.json` },
            ],
            "dev.ucp.shopping.fulfillment": [
              {
                version: UCP_VERSION,
                schema: `https://ucp.dev/${UCP_VERSION}/schemas/shopping/fulfillment.json`,
                extends: "dev.ucp.shopping.checkout",
              },
            ],
          },
          payment_handlers: handlers,
        },
      });
    }
    if (req.path === "/" && req.method === "GET") {
      const link = `${origin}/ad/trail-pro`;
      return sendHtml(res, page(NAME, `<h1>Trail Runner Pro</h1><p>$148. Scan to order.</p><div class="qr">${qrSvg(link)}</div><p class="small">${link}</p>`));
    }
    if (req.path === "/ad/trail-pro" && req.method === "GET") {
      if (!wantsTask(req)) return sendHtml(res, page(NAME, `<h1>${PRODUCT.title}</h1><p>$148.00. This is the shop's normal product page, where you would choose a size and color.</p>`));
      const issued = now();
      const task: Task = {
        universaltrigger: "0.1",
        id: newId("tsk"),
        issuer: origin,
        issuer_name: NAME,
        issued_at: issued,
        expires_at: issued + 600,
        type: "shop", title: "Order Trail Runner Pro",
        asks: [],
        action: { type: "ucp", items: [{ product_id: PRODUCT.id, quantity: 1 }] },
        result_to: ["person"],
        web_url: `${origin}/ad/trail-pro`,
      };
      return send(res, 200, TASK_MEDIA_TYPE, signTask(task, issuer.privateKey, issuer.kid, { allowLocalhost: true }));
    }
    if (req.path === "/ucp/catalog/product" && req.method === "POST") {
      if (!req.headers["ucp-agent"]) throw new HttpError(400, "UCP-Agent is missing");
      const body = parseStrictJson<{ id: string; selected?: { name: string; label: string }[]; preferences?: string[] }>(req.body);
      const product = productView(body.id, body.selected, body.preferences);
      const ucp = { version: UCP_VERSION, capabilities: { "dev.ucp.shopping.catalog.lookup": [{ version: UCP_VERSION }] } };
      if (product) return sendJson(res, 200, { ucp, product });
      // UCP reports an unknown product as a normal response, not an HTTP error.
      return sendJson(res, 200, {
        ucp: { ...ucp, status: "error" },
        messages: [{ type: "error", code: "not_found", content: "No such product", severity: "unrecoverable" }],
      });
    }
    if (req.path === "/ucp/checkout-sessions" || req.path.startsWith("/ucp/checkout-sessions/")) return checkoutApi(req, res);
    if (req.path.startsWith("/pay/")) {
      const checkout = find(req.path.slice(5));
      if (req.method === "POST" && checkout.status === "open") placeOrder(checkout);
      const total = `$${(totalOf(checkout) / 100).toFixed(2)}`;
      return sendHtml(
        res,
        page(
          NAME,
          checkout.orderId
            ? `<h1>Order placed</h1><p>${escapeHtml(checkout.orderId)}</p>`
            : `<h1>Pay ${total}</h1><p>Mock checkout. A real page would ask for your address and card here. No payment is taken.</p><form method="post"><button>Place order</button></form>`,
        ),
      );
    }
    throw new HttpError(404, "Not found");
  };
}
