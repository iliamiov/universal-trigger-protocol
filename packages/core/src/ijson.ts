import { TriggerError } from "./types.ts";

const MAX_JSON_DEPTH = 16;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

export function base64UrlEncode(buf: Uint8Array | Buffer): string {
  return Buffer.from(buf).toString("base64url");
}

export function base64UrlDecode(str: string): Buffer {
  if (typeof str !== "string" || !BASE64URL_RE.test(str) || str.length % 4 === 1) {
    throw new TriggerError("ERR_INVALID_BASE64URL", "Invalid base64url string");
  }
  return Buffer.from(str, "base64url");
}

export function parseStrictJson<T = unknown>(raw: string): T {
  if (typeof raw !== "string") {
    throw new TriggerError("ERR_INVALID_JSON", "JSON input must be a string");
  }

  let pos = 0;
  const len = raw.length;

  function skipWs(): void {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  }

  function parseHex4(): number {
    if (pos + 4 > len) {
      throw new TriggerError("ERR_INVALID_JSON", "Incomplete unicode escape");
    }
    let val = 0;
    for (let i = 0; i < 4; i++) {
      const c = raw.charCodeAt(pos++);
      val <<= 4;
      if (c >= 0x30 && c <= 0x39) {
        val |= c - 0x30;
      } else if (c >= 0x41 && c <= 0x46) {
        val |= c - 0x41 + 10;
      } else if (c >= 0x61 && c <= 0x66) {
        val |= c - 0x61 + 10;
      } else {
        throw new TriggerError("ERR_INVALID_JSON", "Invalid hex digit in unicode escape");
      }
    }
    return val;
  }

  function parseString(): string {
    if (raw.charCodeAt(pos) !== 0x22) {
      throw new TriggerError("ERR_INVALID_JSON", "Expected '\"'");
    }
    pos++;
    let out = "";
    while (pos < len) {
      const c = raw.charCodeAt(pos++);
      if (c === 0x22) {
        return out;
      }
      if (c < 0x20) {
        throw new TriggerError("ERR_INVALID_JSON", "Unescaped control character in JSON string");
      }
      if (c === 0x5c) {
        if (pos >= len) {
          throw new TriggerError("ERR_INVALID_JSON", "Unterminated escape sequence");
        }
        const esc = raw.charCodeAt(pos++);
        switch (esc) {
          case 0x22: out += "\""; break;
          case 0x5c: out += "\\"; break;
          case 0x2f: out += "/"; break;
          case 0x62: out += "\b"; break;
          case 0x66: out += "\f"; break;
          case 0x6e: out += "\n"; break;
          case 0x72: out += "\r"; break;
          case 0x74: out += "\t"; break;
          case 0x75: {
            const hi = parseHex4();
            if (hi >= 0xd800 && hi <= 0xdbff) {
              if (pos + 2 > len || raw.charCodeAt(pos) !== 0x5c || raw.charCodeAt(pos + 1) !== 0x75) {
                throw new TriggerError("ERR_INVALID_JSON", "Lone high surrogate in I-JSON string");
              }
              pos += 2;
              const lo = parseHex4();
              if (lo < 0xdc00 || lo > 0xdfff) {
                throw new TriggerError("ERR_INVALID_JSON", "Invalid low surrogate in I-JSON string");
              }
              out += String.fromCharCode(hi, lo);
            } else if (hi >= 0xdc00 && hi <= 0xdfff) {
              throw new TriggerError("ERR_INVALID_JSON", "Lone low surrogate in I-JSON string");
            } else {
              out += String.fromCharCode(hi);
            }
            break;
          }
          default:
            throw new TriggerError("ERR_INVALID_JSON", "Invalid escape character");
        }
      } else {
        if (c >= 0xd800 && c <= 0xdbff) {
          if (pos >= len) {
            throw new TriggerError("ERR_INVALID_JSON", "Lone high surrogate in I-JSON string");
          }
          const lo = raw.charCodeAt(pos++);
          if (lo < 0xdc00 || lo > 0xdfff) {
            throw new TriggerError("ERR_INVALID_JSON", "Invalid surrogate pair in I-JSON string");
          }
          out += String.fromCharCode(c, lo);
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          throw new TriggerError("ERR_INVALID_JSON", "Lone low surrogate in I-JSON string");
        } else {
          out += String.fromCharCode(c);
        }
      }
    }
    throw new TriggerError("ERR_INVALID_JSON", "Unterminated JSON string");
  }

  function parseNumber(): number {
    const start = pos;
    if (pos < len && raw.charCodeAt(pos) === 0x2d) {
      pos++;
    }
    if (pos >= len) {
      throw new TriggerError("ERR_INVALID_JSON", "Invalid JSON number");
    }
    const first = raw.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
      if (pos < len) {
        const next = raw.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) {
          throw new TriggerError("ERR_INVALID_JSON", "Leading zero in JSON number");
        }
      }
    } else if (first >= 0x31 && first <= 0x39) {
      pos++;
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) {
        pos++;
      }
    } else {
      throw new TriggerError("ERR_INVALID_JSON", "Invalid JSON number");
    }

    if (pos < len && raw.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len || raw.charCodeAt(pos) < 0x30 || raw.charCodeAt(pos) > 0x39) {
        throw new TriggerError("ERR_INVALID_JSON", "Missing fractional digits in JSON number");
      }
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) {
        pos++;
      }
    }

    if (pos < len && (raw.charCodeAt(pos) === 0x65 || raw.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (raw.charCodeAt(pos) === 0x2b || raw.charCodeAt(pos) === 0x2d)) {
        pos++;
      }
      if (pos >= len || raw.charCodeAt(pos) < 0x30 || raw.charCodeAt(pos) > 0x39) {
        throw new TriggerError("ERR_INVALID_JSON", "Missing exponent digits in JSON number");
      }
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) {
        pos++;
      }
    }

    const num = Number(raw.slice(start, pos));
    if (!Number.isFinite(num)) {
      throw new TriggerError("ERR_INVALID_JSON", "Non-finite JSON number");
    }
    return num;
  }

  function parseObject(depth: number): Record<string, unknown> {
    if (depth > MAX_JSON_DEPTH) {
      throw new TriggerError("ERR_MAX_DEPTH", `JSON nesting depth exceeds maximum (${MAX_JSON_DEPTH})`);
    }
    pos++; // consume '{'
    skipWs();
    const obj: Record<string, unknown> = {};
    const seen = new Set<string>();

    if (pos < len && raw.charCodeAt(pos) === 0x7d) {
      pos++;
      return obj;
    }

    while (pos < len) {
      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x22) {
        throw new TriggerError("ERR_INVALID_JSON", "Expected string key in JSON object");
      }
      const key = parseString();
      if (seen.has(key)) {
        throw new TriggerError("ERR_DUPLICATE_JSON_KEY", `Duplicate JSON object key: "${key}"`);
      }
      seen.add(key);

      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x3a) {
        throw new TriggerError("ERR_INVALID_JSON", "Expected ':' after JSON object key");
      }
      pos++;

      const val = parseValue(depth + 1);
      if (key === "__proto__") {
        Object.defineProperty(obj, key, { value: val, enumerable: true, configurable: true, writable: true });
      } else {
        obj[key] = val;
      }

      skipWs();
      if (pos >= len) {
        throw new TriggerError("ERR_INVALID_JSON", "Unterminated JSON object");
      }
      const ch = raw.charCodeAt(pos);
      if (ch === 0x7d) {
        pos++;
        return obj;
      }
      if (ch !== 0x2c) {
        throw new TriggerError("ERR_INVALID_JSON", "Expected ',' or '}' in JSON object");
      }
      pos++;
    }
    throw new TriggerError("ERR_INVALID_JSON", "Unterminated JSON object");
  }

  function parseArray(depth: number): unknown[] {
    if (depth > MAX_JSON_DEPTH) {
      throw new TriggerError("ERR_MAX_DEPTH", `JSON nesting depth exceeds maximum (${MAX_JSON_DEPTH})`);
    }
    pos++; // consume '['
    skipWs();
    const arr: unknown[] = [];

    if (pos < len && raw.charCodeAt(pos) === 0x5d) {
      pos++;
      return arr;
    }

    while (pos < len) {
      arr.push(parseValue(depth + 1));
      skipWs();
      if (pos >= len) {
        throw new TriggerError("ERR_INVALID_JSON", "Unterminated JSON array");
      }
      const ch = raw.charCodeAt(pos);
      if (ch === 0x5d) {
        pos++;
        return arr;
      }
      if (ch !== 0x2c) {
        throw new TriggerError("ERR_INVALID_JSON", "Expected ',' or ']' in JSON array");
      }
      pos++;
    }
    throw new TriggerError("ERR_INVALID_JSON", "Unterminated JSON array");
  }

  function parseValue(depth: number): unknown {
    skipWs();
    if (pos >= len) {
      throw new TriggerError("ERR_INVALID_JSON", "Unexpected end of JSON input");
    }
    const ch = raw.charCodeAt(pos);
    if (ch === 0x7b) return parseObject(depth);
    if (ch === 0x5b) return parseArray(depth);
    if (ch === 0x22) return parseString();
    if (ch === 0x74) {
      if (raw.startsWith("true", pos)) {
        pos += 4;
        return true;
      }
      throw new TriggerError("ERR_INVALID_JSON", "Invalid literal");
    }
    if (ch === 0x66) {
      if (raw.startsWith("false", pos)) {
        pos += 5;
        return false;
      }
      throw new TriggerError("ERR_INVALID_JSON", "Invalid literal");
    }
    if (ch === 0x6e) {
      if (raw.startsWith("null", pos)) {
        pos += 4;
        return null;
      }
      throw new TriggerError("ERR_INVALID_JSON", "Invalid literal");
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      return parseNumber();
    }
    throw new TriggerError("ERR_INVALID_JSON", `Unexpected character at position ${pos}`);
  }

  const result = parseValue(1);
  skipWs();
  if (pos !== len) {
    throw new TriggerError("ERR_INVALID_JSON", `Trailing tokens at position ${pos}`);
  }
  return result as T;
}
