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

const FORMAT_CHAR_RE = /[\p{Cf}\p{Zl}\p{Zp}]/u;
/** Scripts that need joiners to be spelled correctly, such as Persian and Hindi. */
const JOINING_SCRIPT_RE =
  /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Mongolian}]/u;
const EMOJI_PART_RE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]/u;
/** Has something to see. The listed characters count as letters or symbols, but are drawn as blanks. */
const VISIBLE_RE = /(?![\u115f\u1160\u2800\u3164\uffa0])[\p{L}\p{N}\p{P}\p{S}]/u;

/** Joiners and emoji selectors are normal inside some words and emoji, and a way to hide things anywhere else. */
function isLegitimateJoiner(chars: string[], i: number): boolean {
  const [before, ch, after] = [chars[i - 1], chars[i], chars[i + 1]];
  if (before === undefined) return false;
  if (ch === "\ufe0f" && after === "\u20e3") return /[0-9#*]/.test(before); // Keycaps, such as 1 in a box.
  if (ch === "\ufe0e" || ch === "\ufe0f") return /\p{Extended_Pictographic}/u.test(before);
  if (after === undefined) return false;
  if (ch !== "\u200c" && ch !== "\u200d") return false;
  // Vowel marks belong to no script of their own, so look at the letter that carries them.
  const letter = chars.slice(0, i).findLast((item) => !/\p{M}/u.test(item) || JOINING_SCRIPT_RE.test(item));
  if (letter && JOINING_SCRIPT_RE.test(letter) && JOINING_SCRIPT_RE.test(after)) return true;
  return ch === "\u200d" && EMOJI_PART_RE.test(before) && /\p{Extended_Pictographic}/u.test(after);
}

export function validateSafeString(
  str: string,
  maxLen = 120,
): { ok: true; normalized: string } | { ok: false; code: string; reason: string } {
  if (typeof str !== "string") {
    return { ok: false, code: "ERR_UNSAFE_STRING", reason: "Value is not a string" };
  }

  const chars = [...str];
  for (const [i, ch] of chars.entries()) {
    const cp = ch.codePointAt(0)!;
    if (isLegitimateJoiner(chars, i)) continue;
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

  if (!VISIBLE_RE.test(str)) {
    return { ok: false, code: "ERR_UNSAFE_STRING_BLANK", reason: "Text has nothing visible in it" };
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
