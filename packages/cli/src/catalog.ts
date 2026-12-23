import { parseStrictJson, TriggerError, readLimited, safeFetch } from "@universaltrigger/core";
import type { Task } from "@universaltrigger/core";
import { askerOf } from "./client.ts";
import type { Asker, Person, ProductChoice } from "./client.ts";
import { safeText } from "./ucp.ts";
import type { UcpOptions } from "./ucp.ts";

const MAX_CATALOG_BYTES = 1_048_576;
const MAX_ROUNDS = 20;

/** One exact variant, ready for checkout. `options` is what was chosen, such as "Size: 10". */
export interface ResolvedItem {
  id: string;
  quantity: number;
  options: string[];
}

interface SelectedOption {
  name: string;
  label: string;
}

/** The parts of a UCP Get Product response this client reads (UCP 2026-08-25). */
interface Product {
  title: string;
  options: { name: string; values: { label: string; available?: boolean; exists?: boolean }[] }[];
  /** The selection the shop actually used. It can differ from the one that was asked for. */
  selected: SelectedOption[];
  /** Only the variants that match `selected`, not every variant. */
  variants: { id: string; options: SelectedOption[]; availability?: { available?: boolean } }[];
}

/** Checks every name and label once, so they can be compared, shown and sent back safely. Null if malformed. */
function readProduct(product: Partial<Product> | undefined): Product | null {
  const clean = (option: SelectedOption) => ({ name: safeText(option.name), label: safeText(option.label) });
  try {
    if (!product) return null; // An unknown product comes back without one.
    return {
      title: safeText(product.title, 300),
      options: (product.options ?? []).map((option) => ({
        name: safeText(option.name),
        values: option.values.map((value) => ({ ...value, label: safeText(value.label) })),
      })),
      selected: (product.selected ?? []).map(clean),
      variants: (product.variants ?? []).map((variant) => ({ ...variant, options: (variant.options ?? []).map(clean) })),
    };
  } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

async function getProduct(endpoint: string, id: string, chosen: Map<string, string>, opts: UcpOptions): Promise<Product | null> {
  const selected = [...chosen].map(([name, label]) => ({ name, label }));
  const request = {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "UCP-Agent": `profile="${opts.ucpAgentProfile}"`,
    },
    // When a combination doesn't exist, the shop drops options from the end of `preferences`, so the newest goes first.
    body: JSON.stringify({ id, ...(selected.length > 0 ? { selected, preferences: [...chosen.keys()] } : {}) }),
  };
  const { res } = await safeFetch(`${endpoint}/catalog/product`, request, opts);
  if (!res.ok) return null;
  return readProduct(parseStrictJson<{ product?: Partial<Product> }>(await readLimited(res, MAX_CATALOG_BYTES)).product);
}

const isChosen = (chosen: Map<string, string>, option: SelectedOption) => chosen.get(option.name) === option.label;

/**
 * Narrows a product to one variant, one or more options at a time. The option names are the shop's, so this
 * works for any product. Returns "none" if nothing can be bought and "stopped" if the person stops.
 */
async function chooseVariant(
  endpoint: string,
  productId: string,
  shop: Asker,
  person: Person,
  opts: UcpOptions,
): Promise<Omit<ResolvedItem, "quantity"> | "none" | "stopped"> {
  const chosen = new Map<string, string>();
  /** Values of a first choice that turned out to have nothing in stock. */
  const soldOut = new Set<string>();
  let problem: string | undefined;
  /** Takes back the newest choice because nothing is in stock with it. False when there is none to take back. */
  const undoLast = (): boolean => {
    const last = [...chosen].at(-1);
    if (!last) return false;
    problem = `Out of stock: ${[...chosen.values()].join(", ")}.`;
    if (chosen.size === 1) soldOut.add(JSON.stringify(last));
    chosen.delete(last[0]);
    return true;
  };

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const product = await getProduct(endpoint, productId, chosen, opts);
    if (!product) return "none";
    const { selected: used, options } = product;

    // The shop dropped part of the selection, so that combination doesn't exist.
    const dropped = [...chosen].filter(([name, label]) => !used.some((item) => item.name === name && item.label === label));
    if (dropped.length > 0) {
      problem = `Not available: ${[...chosen.values()].join(", ")}.`;
      if (chosen.size === 1) soldOut.add(JSON.stringify(dropped[0]));
      for (const [name] of dropped) chosen.delete(name);
      continue;
    }

    if (options.every((option) => chosen.has(option.name))) {
      const matches = product.variants.filter((variant) =>
        options.every((option) => variant.options.some((item) => item.name === option.name && isChosen(chosen, item))),
      );
      const inStock = matches.filter((item) => item.availability?.available !== false);
      if (inStock.length === 1) {
        return { id: inStock[0].id, options: [...chosen].map(([name, label]) => `${name}: ${label}`) };
      }
      // Several variants with the same options can't be told apart here, so the shop's page has to do it.
      if (inStock.length > 1 || !undoLast()) return "none";
      // Ask again below, using this response's stock flags.
    }

    const choice: ProductChoice = {
      shop,
      title: product.title,
      options: options.map((option) => {
        // A shop's stock flags are relative to `selected`, which starts as its own default. "No" only counts
        // when it doesn't depend on something the person never chose.
        const reliable = used.every((item) => item.name === option.name || isChosen(chosen, item));
        return {
          name: option.name,
          values: option.values.map((value) => {
            const { label } = value;
            const refused = value.available === false || value.exists === false;
            const gone = soldOut.has(JSON.stringify([option.name, label])) || (reliable && refused);
            return { label, ...(gone ? { available: false } : value.available ? { available: true } : {}) };
          }),
        };
      }),
      chosen: Object.fromEntries(chosen),
      ...(problem ? { problem } : {}),
    };
    problem = undefined;

    const open = choice.options.filter((option) => !chosen.has(option.name));
    if (open.some((option) => option.values.every((value) => value.available === false))) {
      if (!undoLast()) return "none";
      continue;
    }

    const answer = await person.chooseVariant?.(choice);
    if (!answer) return "stopped";
    const picks = Object.entries(answer);
    if (picks.length === 0) return "stopped";
    for (const [name, label] of picks) {
      const value = open.find((option) => option.name === name)?.values.find((item) => item.label === label);
      if (!value || value.available === false) {
        throw new TriggerError("ERR_INVALID_CHOICE", `"${name}: ${label}" is not a choice for this product`);
      }
      chosen.set(name, label);
    }
  }
  return "none";
}

/** Turns the task's items into exact variants, using the shop's catalog for any that name only a product. */
export async function resolveItems(
  task: Task,
  shop: { endpoint: string; hasCatalog: boolean },
  person: Person,
  opts: UcpOptions,
): Promise<ResolvedItem[] | "none" | "stopped"> {
  if (task.action.type !== "ucp") return "none";
  const items: ResolvedItem[] = [];
  for (const item of task.action.items) {
    if ("id" in item) {
      items.push({ ...item, options: [] });
      continue;
    }
    if (!shop.hasCatalog || !person.chooseVariant) return "none";
    const variant = await chooseVariant(shop.endpoint, item.product_id, askerOf(task, person), person, opts);
    if (typeof variant === "string") return variant;
    items.push({ ...variant, quantity: item.quantity });
  }
  return items;
}
