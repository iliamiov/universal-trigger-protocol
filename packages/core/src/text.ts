import { TriggerError } from "./types.ts";
import type { Money } from "./types.ts";

export const ISO_4217_EXPONENTS: Readonly<Record<string, number>> = Object.freeze({
  AED: 2,
  AUD: 2,
  BHD: 3,
  BRL: 2,
  CAD: 2,
  CHF: 2,
  CLP: 0,
  CNY: 2,
  CZK: 2,
  DKK: 2,
  EUR: 2,
  GBP: 2,
  HKD: 2,
  HUF: 2,
  IDR: 2,
  ILS: 2,
  INR: 2,
  ISK: 0,
  JOD: 3,
  JPY: 0,
  KRW: 0,
  KWD: 3,
  MXN: 2,
  MYR: 2,
  NOK: 2,
  NZD: 2,
  OMR: 3,
  PHP: 2,
  PLN: 2,
  SAR: 2,
  SEK: 2,
  SGD: 2,
  THB: 2,
  TND: 3,
  TRY: 2,
  TWD: 2,
  USD: 2,
  VND: 0,
  ZAR: 2,
});

const FORMAT_CHAR_RE = /\p{Cf}/u;

export function validateSafeString(
  str: string,
  maxLen = 120,
): { ok: true; normalized: string } | { ok: false; code: string; reason: string } {
  if (typeof str !== "string") {
    return { ok: false, code: "ERR_UNSAFE_STRING", reason: "Value is not a string" };
  }

  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    // Plane-14 Unicode Tags (U+E0000–U+E007F)
    if (cp >= 0xe0000 && cp <= 0xe007f) {
      return {
        ok: false,
        code: "ERR_UNSAFE_STRING_UNICODE_TAGS",
        reason: `Forbidden Plane-14 Unicode Tag character U+${cp.toString(16).toUpperCase()}`,
      };
    }
    // Variation Selectors (U+FE00–U+FE0F, U+E0100–U+E01EF)
    if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) {
      return {
        ok: false,
        code: "ERR_UNSAFE_STRING_VARIATION_SELECTOR",
        reason: `Forbidden Variation Selector U+${cp.toString(16).toUpperCase()}`,
      };
    }
    // C0/C1 controls & line breaks
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      return {
        ok: false,
        code: "ERR_UNSAFE_STRING_CONTROL",
        reason: `Forbidden control character U+${cp.toString(16).toUpperCase().padStart(4, "0")}`,
      };
    }
    // BiDi overrides & directional isolates
    if (
      cp === 0x061c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069)
    ) {
      return {
        ok: false,
        code: "ERR_UNSAFE_STRING_BIDI",
        reason: `Forbidden BiDi control character U+${cp.toString(16).toUpperCase().padStart(4, "0")}`,
      };
    }
    // Other Unicode Cf format characters (zero-width joiners/non-joiners/BOM/etc.)
    if (FORMAT_CHAR_RE.test(ch)) {
      return {
        ok: false,
        code: "ERR_UNSAFE_STRING_FORMAT_CHAR",
        reason: `Forbidden Unicode format character U+${cp.toString(16).toUpperCase().padStart(4, "0")}`,
      };
    }
  }

  const normalized = str.normalize("NFC");
  if ([...normalized].length > maxLen) {
    return {
      ok: false,
      code: "ERR_UNSAFE_STRING_LENGTH",
      reason: `String exceeds maximum length (${maxLen})`,
    };
  }

  return { ok: true, normalized };
}

function assertValidMoney(money: Money, label: string): number {
  if (typeof money !== "object" || money === null) {
    throw new TriggerError("ERR_INVALID_MONEY", `${label} must be a Money object`);
  }
  if (typeof money.amount !== "number" || !Number.isSafeInteger(money.amount)) {
    throw new TriggerError("ERR_INVALID_MONEY", `${label}.amount must be a safe integer`);
  }
  if (typeof money.currency !== "string" || !(money.currency in ISO_4217_EXPONENTS)) {
    throw new TriggerError("ERR_UNSUPPORTED_CURRENCY", `Unsupported ISO-4217 currency: "${String(money.currency)}"`);
  }
  return ISO_4217_EXPONENTS[money.currency];
}

export function formatMoney(money: Money): string {
  const exp = assertValidMoney(money, "money");
  const neg = money.amount < 0;
  const abs = Math.abs(money.amount);
  const sign = neg ? "-" : "";
  if (exp === 0) {
    return `${sign}${abs} ${money.currency}`;
  }
  const factor = Math.pow(10, exp);
  const whole = Math.floor(abs / factor);
  const frac = String(abs % factor).padStart(exp, "0");
  return `${sign}${whole}.${frac} ${money.currency}`;
}
