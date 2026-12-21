import { parseStrictJson } from "@universaltrigger/core";
import { HttpError, newId, sendJson } from "./issuer.ts";
import type { Handler } from "./issuer.ts";

interface Token {
  shop: string;
  checkoutId: string;
  amount: number;
  currency: string;
  used: boolean;
}

/**
 * MOCK payment provider. It moves no money and skips what a real provider must do: check who is asking for a token,
 * hold a real card, and check that the charge comes from that shop.
 */
export function mockPay(): Handler {
  const tokens = new Map<string, Token>();
  return (req, res) => {
    if (req.path === "/tokens" && req.method === "POST") {
      const body = parseStrictJson<{ shop?: string; amount?: number; currency?: string; binding?: { type?: string; id?: string } }>(req.body);
      const { shop, amount, currency, binding } = body;
      if (!shop || !currency || !Number.isSafeInteger(amount) || binding?.type !== "dev.ucp.shopping.checkout" || !binding.id) {
        throw new HttpError(400, "A token needs a shop, amount, currency and checkout");
      }
      const token = newId("mocktok");
      tokens.set(token, { shop, checkoutId: binding.id, amount: amount as number, currency, used: false });
      return sendJson(res, 201, { token });
    }
    if (req.path === "/charges" && req.method === "POST") {
      const charge = parseStrictJson<Omit<Token, "used"> & { token: string }>(req.body);
      const token = tokens.get(charge.token);
      // A token works once, for one shop, checkout and exact amount.
      const matches = (["shop", "checkoutId", "amount", "currency"] as const).every((field) => token?.[field] === charge[field]);
      if (!token || token.used || !matches) throw new HttpError(402, "Declined");
      token.used = true;
      return sendJson(res, 201, { charged: true });
    }
    throw new HttpError(404, "Not found");
  };
}
