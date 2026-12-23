import crypto from "node:crypto";
import { base64UrlDecode, base64UrlEncode, parseStrictJson } from "./ijson.ts";
import { TriggerError } from "./types.ts";
import type { TriggerJwk } from "./types.ts";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_N = P256_N >> 1n;

// Canonical 8 low-order Ed25519 curve points (hex)
const ED25519_SMALL_ORDER_POINTS = new Set<string>([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "0000000000000000000000000000000000000000000000000000000000000080",
]);

function readLittleEndianUint256(buf: Uint8Array): bigint {
  let result = 0n;
  for (let i = buf.length - 1; i >= 0; i--) {
    result = (result << 8n) | BigInt(buf[i]);
  }
  return result;
}

function readBigEndianUint256(buf: Uint8Array): bigint {
  let result = 0n;
  for (let i = 0; i < buf.length; i++) {
    result = (result << 8n) | BigInt(buf[i]);
  }
  return result;
}

function writeBigEndianUint256(n: bigint): Buffer {
  const hex = n.toString(16).padStart(64, "0");
  return Buffer.from(hex, "hex");
}

function normalizeEs256LowS(sig: Buffer): Buffer {
  if (sig.length !== 64) {
    throw new TriggerError("ERR_INVALID_SIGNATURE", "ES256 signature must be 64 bytes");
  }
  const r = sig.subarray(0, 32);
  const s = readBigEndianUint256(sig.subarray(32, 64));
  if (s > P256_HALF_N) {
    return Buffer.concat([r, writeBigEndianUint256(P256_N - s)]);
  }
  return sig;
}

function assertCanonicalEd25519(sig: Buffer, pubX: string): void {
  if (sig.length !== 64) {
    throw new TriggerError("ERR_INVALID_SIGNATURE", "Ed25519 signature must be 64 bytes");
  }
  const s = readLittleEndianUint256(sig.subarray(32, 64));
  if (s >= ED25519_L) {
    throw new TriggerError("ERR_INVALID_SIGNATURE", "Non-canonical Ed25519 S scalar (>= L)");
  }
  const pubRaw = base64UrlDecode(pubX);
  if (pubRaw.length !== 32 || ED25519_SMALL_ORDER_POINTS.has(pubRaw.toString("hex"))) {
    throw new TriggerError("ERR_INVALID_KEY", "Small-order or malformed Ed25519 public key");
  }
}

function assertLowSEs256(sig: Buffer): void {
  if (sig.length !== 64) {
    throw new TriggerError("ERR_INVALID_SIGNATURE", "ES256 signature must be 64 bytes");
  }
  const r = readBigEndianUint256(sig.subarray(0, 32));
  const s = readBigEndianUint256(sig.subarray(32, 64));
  if (r === 0n || r >= P256_N || s === 0n || s > P256_HALF_N) {
    throw new TriggerError("ERR_INVALID_SIGNATURE", "Non-canonical or high-S ES256 signature");
  }
}

function createPublicKeyFromTriggerJwk(jwk: TriggerJwk, alg: "EdDSA" | "ES256"): crypto.KeyObject {
  if (alg === "EdDSA") {
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
      throw new TriggerError("ERR_INVALID_KEY", "JWK does not match EdDSA/Ed25519");
    }
    return crypto.createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: jwk.x },
      format: "jwk",
    });
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new TriggerError("ERR_INVALID_KEY", "JWK does not match ES256/P-256");
  }
  return crypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
    format: "jwk",
  });
}

function findAndCheckJwk(
  jwks: TriggerJwk[],
  kid: string,
): TriggerJwk {
  const jwk = jwks.find((k) => k.kid === kid);
  if (!jwk) {
    throw new TriggerError("ERR_UNKNOWN_KEY", `No matching key found in JWKS for kid "${kid}"`);
  }
  if (jwk.status === "revoked") {
    throw new TriggerError("ERR_REVOKED_KEY", `Key "${kid}" is marked revoked`);
  }
  return jwk;
}

export function importEd25519FromSeedHex(
  seedHex: string,
  kid: string,
): { publicJwk: TriggerJwk; privateKey: crypto.KeyObject } {
  if (typeof seedHex !== "string" || !/^[0-9a-fA-F]{64}$/.test(seedHex)) {
    throw new TriggerError("ERR_INVALID_KEY", "Ed25519 seed must be a 64-character hex string");
  }
  const seed = Buffer.from(seedHex, "hex");
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({ key: pkcs8Der, format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey(privateKey);
  const exported = publicKey.export({ format: "jwk" }) as { x: string };

  const publicJwk: TriggerJwk = {
    kty: "OKP",
    crv: "Ed25519",
    alg: "EdDSA",
    use: "sig",
    kid,
    x: exported.x,
    status: "active",
  };
  return { publicJwk, privateKey };
}

export function generateEd25519Keypair(
  kid: string,
): { publicJwk: TriggerJwk; privateKey: crypto.KeyObject; privateSeedHex: string } {
  const privateSeedHex = crypto.randomBytes(32).toString("hex");
  const { publicJwk, privateKey } = importEd25519FromSeedHex(privateSeedHex, kid);
  return { publicJwk, privateKey, privateSeedHex };
}

export function signJws(
  payload: unknown,
  privateKey: crypto.KeyObject,
  header: { alg?: "EdDSA" | "ES256"; typ: string; kid: string },
): string {
  const alg = header.alg ?? "EdDSA";
  if (alg !== "EdDSA" && alg !== "ES256") {
    throw new TriggerError("ERR_FORBIDDEN_ALGORITHM", `Unsupported signing algorithm: ${String(alg)}`);
  }
  const protectedHeader = { alg, typ: header.typ, kid: header.kid };
  const b64Header = base64UrlEncode(Buffer.from(JSON.stringify(protectedHeader), "utf8"));
  const payloadBytes =
    typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : Buffer.from(JSON.stringify(payload), "utf8");
  const b64Payload = base64UrlEncode(payloadBytes);
  const signingInput = `${b64Header}.${b64Payload}`;
  const inputBuf = Buffer.from(signingInput, "ascii");

  const sig =
    alg === "EdDSA"
      ? crypto.sign(null, inputBuf, privateKey)
      : normalizeEs256LowS(crypto.sign("sha256", inputBuf, { key: privateKey, dsaEncoding: "ieee-p1363" }));

  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export function verifyJws<T = unknown>(
  compactJws: string,
  jwks: TriggerJwk[],
  opts: { expectedTyp: string },
): { header: Record<string, unknown>; payload: T; kid: string } {
  if (typeof compactJws !== "string") {
    throw new TriggerError("ERR_INVALID_JWS", "JWS token must be a string");
  }
  const parts = compactJws.split(".");
  if (parts.length !== 3) {
    throw new TriggerError("ERR_INVALID_JWS", "Compact JWS must have exactly 3 segments");
  }
  const [b64Header, b64Payload, b64Sig] = parts;

  const headerRaw = base64UrlDecode(b64Header).toString("utf8");
  const header = parseStrictJson<Record<string, unknown>>(headerRaw);
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    throw new TriggerError("ERR_INVALID_JWS", "JWS header must be a JSON object");
  }

  // Ban embedded untrusted key material & forbidden algorithms
  if ("jwk" in header || "jku" in header || "x5u" in header || "x5c" in header) {
    throw new TriggerError("ERR_FORBIDDEN_ALGORITHM", "Embedded untrusted key headers (jwk/jku/x5u/x5c) are forbidden");
  }
  // RFC 7515: refuse a token that names critical headers we don't understand. We understand none.
  if ("crit" in header) {
    throw new TriggerError("ERR_INVALID_JWS", "Critical headers (crit) are not supported");
  }
  const alg = header.alg;
  if (alg !== "EdDSA" && alg !== "ES256") {
    throw new TriggerError("ERR_FORBIDDEN_ALGORITHM", `Forbidden JWS algorithm: ${String(alg)}`);
  }

  if (header.typ !== opts.expectedTyp) {
    throw new TriggerError("ERR_INVALID_JWS_TYP", `Expected JWS typ "${opts.expectedTyp}", got "${String(header.typ)}"`);
  }

  const kid = header.kid;
  if (typeof kid !== "string" || kid.length === 0) {
    throw new TriggerError("ERR_MISSING_KID", "JWS protected header MUST include non-empty kid");
  }

  const jwk = findAndCheckJwk(jwks, kid);
  const pubKey = createPublicKeyFromTriggerJwk(jwk, alg);
  const sig = base64UrlDecode(b64Sig);
  const signingInputBuf = Buffer.from(`${b64Header}.${b64Payload}`, "ascii");

  let valid: boolean;
  if (alg === "EdDSA") {
    assertCanonicalEd25519(sig, jwk.x);
    valid = crypto.verify(null, signingInputBuf, pubKey, sig);
  } else {
    assertLowSEs256(sig);
    valid = crypto.verify("sha256", signingInputBuf, { key: pubKey, dsaEncoding: "ieee-p1363" }, sig);
  }

  if (!valid) {
    throw new TriggerError("ERR_INVALID_SIGNATURE", "JWS signature verification failed");
  }

  const payloadRaw = base64UrlDecode(b64Payload).toString("utf8");
  const payload = parseStrictJson<T>(payloadRaw);
  return { header, payload, kid };
}
