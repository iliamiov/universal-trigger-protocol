import { parseStrictJson, TriggerError, readLimited, safeFetch } from "@universaltrigger/core";

export interface PaymentRequest {
  /** The shop's origin, as confirmed by its signature. */
  shop: string;
  checkoutId: string;
  amount: number;
  currency: string;
  /** The shop's settings for this handler. Written by the shop, so never treat an address in here as the provider's. */
  config: unknown;
}

export interface PaymentInstrument {
  type: string;
  credential: { type: string; [field: string]: unknown };
  display?: Record<string, unknown>;
}

/** A way to pay that this app supports, such as Google Pay. The payment provider defines how it works. */
export interface PaymentHandler {
  /** The provider's UCP handler name, such as "com.google.pay". */
  name: string;
  /** Shown on the approval sheet, such as "Visa •••• 4242". */
  label: string;
  /**
   * Gets a one-time credential from the provider. Called only after approval, with the final price. It should be
   * limited to this shop, checkout and amount wherever the provider allows. Undefined means payment was declined.
   */
  pay(request: PaymentRequest): Promise<PaymentInstrument | undefined>;
}

/** The app never carries card numbers. A network token's `number` is a stand-in that is useless on its own. */
export function assertNoCardNumber({ credential }: PaymentInstrument): void {
  if (("number" in credential && credential.type !== "network_token") || credential.type === "pan") {
    throw new TriggerError("ERR_CARD_NUMBER", "The payment handler returned a card number instead of a token");
  }
}

export const MOCK_PAY = "com.example.mock_pay";

/** MOCK, for the localhost demo. It stands in for a real provider and moves no money. */
export function mockPayHandler(providerUrl: string): PaymentHandler {
  const { hostname, origin } = new URL(providerUrl);
  if (!["127.0.0.1", "localhost"].includes(hostname)) throw new TriggerError("ERR_MOCK_PAY", "Mock Pay only runs on this computer");
  return {
    name: MOCK_PAY,
    label: "Mock Pay •••• 4242 (no real money)",
    async pay({ shop, checkoutId, amount, currency }) {
      const body = JSON.stringify({ shop, amount, currency, binding: { type: "dev.ucp.shopping.checkout", id: checkoutId } });
      const headers = { "Content-Type": "application/json", Accept: "application/json" };
      const { res } = await safeFetch(`${origin}/tokens`, { method: "POST", headers, body }, { allowLocalhost: true });
      if (!res.ok) return undefined;
      const { token } = parseStrictJson<{ token: string }>(await readLimited(res));
      return { type: "card", credential: { type: "mock_token", token }, display: { brand: "mock", last_digits: "4242" } };
    },
  };
}
