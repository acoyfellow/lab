/**
 * Receipt — minimal signed envelope around a capa-style { result, evidence } pair
 * (or any safely-canonicalizable JSON payload).
 *
 * THREAT MODEL — READ THIS FIRST.
 *
 * What this IS:
 *   - A *host-internal* integrity check. The signing key (RECEIPT_SIGNING_KEY)
 *     lives on the host. Any actor that holds the key can sign or verify any
 *     payload. This is enough to detect tampering by code that does NOT hold
 *     the key — e.g. a guest worker, a downstream consumer that only verifies,
 *     or storage layers between host writes and host reads.
 *
 * What this is NOT:
 *   - A third-party-verifiable attestation. HMAC is symmetric; the verifier
 *     and the signer share secrets, so an HMAC-signed receipt does not prove
 *     to a third party that the *host* produced it (vs. any other holder of
 *     the key). For third-party attestation you want an asymmetric scheme
 *     (Ed25519 via Web Crypto). The envelope below is deliberately versioned
 *     (`v`) and key-id'd (`keyId`) so we can introduce an asymmetric `alg`
 *     without a breaking change.
 *
 * CANONICALIZATION CHOICE.
 *   We intentionally do NOT implement RFC 8785 (JCS). Instead we *reject* any
 *   payload that is not safely canonicalizable, so two different payloads can
 *   never produce identical signed bytes:
 *     - `undefined`            -> reject (would be silently dropped by JSON)
 *     - `NaN`, `+/-Infinity`   -> reject (would be coerced to `null`)
 *     - `BigInt`               -> reject (JSON.stringify throws)
 *     - `Symbol`, `function`   -> reject (silently dropped/dropped-as-undefined)
 *     - any object with a `toJSON` method -> reject (silent custom shape)
 *     - Dates                  -> reject by virtue of the `toJSON` rule
 *   This is more conservative than JCS — the caller must hand us a value that
 *   is *already* a tree of plain objects, arrays, strings, finite numbers,
 *   booleans, and nulls. Within that subset, sortKeys gives us a stable
 *   serialization.
 *
 *   If a future caller needs Dates / numbers like `Infinity`, pre-serialize
 *   them on the caller side (e.g. ISO strings, sentinel values). The receipt
 *   layer refuses to guess.
 */

export const RECEIPT_SCHEMA_VERSION = 1 as const

export type SignedReceiptPayload = {
  /** Envelope schema version. Pinned to 1 today. */
  v: typeof RECEIPT_SCHEMA_VERSION
  /** Stable identifier for the signing key (so a verifier can pick the right key). */
  keyId: string
  /** Run id that produced this receipt — ties it to a Loader execution. */
  runId: string
  /** Allowed methods used during the run, for auditability. */
  scope: { allowedMethods: readonly string[] }
  /** The capa-style envelope (or any JSON value). MUST be safely canonicalizable. */
  payload: unknown
  /** ISO timestamp of signing. */
  issuedAt: string
}

export type SignedReceipt = SignedReceiptPayload & {
  /**
   * Algorithm. Only "HMAC-SHA256" supported today. HMAC is a HOST-INTERNAL
   * integrity check, NOT a third-party-verifiable attestation. See the file
   * banner for the threat model.
   */
  alg: "HMAC-SHA256"
  /** Hex-encoded MAC over canonical JSON of SignedReceiptPayload. */
  sig: string
}

const ALG: SignedReceipt["alg"] = "HMAC-SHA256"

/**
 * Canonical JSON: stable key ordering at every object level, applied AFTER
 * the input has been validated as safely canonicalizable. Required so the
 * MAC is reproducible across runtimes / language stacks.
 */
export function canonicalJSON(v: unknown): string {
  assertCanonicalizable(v, "$")
  return JSON.stringify(sortKeys(v))
}

/**
 * Throw if `v` (or anything reachable from it) is a value JSON cannot
 * round-trip losslessly. We do this *before* serialization so two payloads
 * that JSON.stringify would coerce to identical bytes are guaranteed to come
 * from identical inputs.
 */
function assertCanonicalizable(v: unknown, path: string): void {
  if (v === null) return
  const t = typeof v
  if (t === "string" || t === "boolean") return
  if (t === "number") {
    if (!Number.isFinite(v as number)) {
      throw new ReceiptCanonicalizationError(
        `non-canonicalizable number at ${path}: ${String(v)} (NaN/Infinity not allowed)`,
      )
    }
    return
  }
  if (t === "undefined") {
    throw new ReceiptCanonicalizationError(
      `non-canonicalizable value at ${path}: undefined (would be silently dropped by JSON)`,
    )
  }
  if (t === "bigint") {
    throw new ReceiptCanonicalizationError(
      `non-canonicalizable bigint at ${path}: JSON.stringify cannot represent BigInt`,
    )
  }
  if (t === "function" || t === "symbol") {
    throw new ReceiptCanonicalizationError(
      `non-canonicalizable ${t} at ${path}`,
    )
  }
  if (t === "object") {
    // Reject any custom serialization hook, including Date (Date.prototype.toJSON).
    // We do not want a silent shape transform — the caller must convert Dates
    // to ISO strings (or whatever they intend) explicitly.
    if (typeof (v as { toJSON?: unknown }).toJSON === "function") {
      throw new ReceiptCanonicalizationError(
        `non-canonicalizable object at ${path}: has toJSON (Date / custom serializer rejected — pre-serialize on caller side)`,
      )
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        assertCanonicalizable(v[i], `${path}[${i}]`)
      }
      return
    }
    // Refuse non-plain objects. We accept null-prototype and Object.prototype
    // objects only. Maps, Sets, typed arrays, class instances, etc. have no
    // canonical JSON form.
    const proto = Object.getPrototypeOf(v)
    if (proto !== null && proto !== Object.prototype) {
      throw new ReceiptCanonicalizationError(
        `non-canonicalizable object at ${path}: only plain objects allowed (got ${proto?.constructor?.name ?? "non-plain"})`,
      )
    }
    // Symbol-keyed properties are silently dropped by JSON.stringify — refuse.
    const symKeys = Object.getOwnPropertySymbols(v as object)
    if (symKeys.length > 0) {
      throw new ReceiptCanonicalizationError(
        `non-canonicalizable object at ${path}: contains symbol keys`,
      )
    }
    for (const k of Object.keys(v as Record<string, unknown>)) {
      assertCanonicalizable((v as Record<string, unknown>)[k], `${path}.${k}`)
    }
    return
  }
  throw new ReceiptCanonicalizationError(
    `non-canonicalizable value at ${path}: unknown type ${t}`,
  )
}

export class ReceiptCanonicalizationError extends Error {
  readonly name = "ReceiptCanonicalizationError"
}

function sortKeys(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map(sortKeys)
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(v as Record<string, unknown>).sort()) {
    out[k] = sortKeys((v as Record<string, unknown>)[k])
  }
  return out
}

async function importHmacKey(key: string): Promise<CryptoKey> {
  const enc = new TextEncoder()
  return crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )
}

async function hmacHex(cryptoKey: CryptoKey, message: string): Promise<string> {
  const sig = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(message),
  )
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length % 2 !== 0) return null
  // Use an explicit ArrayBuffer (not the default ArrayBufferLike) so the
  // Uint8Array is a valid BufferSource for crypto.subtle.verify under
  // strict workers-types/lib.dom typings.
  const buf = new ArrayBuffer(hex.length / 2)
  const out = new Uint8Array(buf)
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(hex.substr(i * 2, 2), 16)
    if (Number.isNaN(byte)) return null
    out[i] = byte
  }
  return out
}

export interface SignReceiptInput {
  runId: string
  scope: { allowedMethods: readonly string[] }
  payload: unknown
  issuedAt?: string
  /** Stable identifier for the signing key. Defaults to "default". */
  keyId?: string
}

/**
 * Sign an arbitrary payload. `key` is a shared secret. In lab the convention is
 * RECEIPT_SIGNING_KEY from env, but any string is fine for the function itself.
 *
 * Throws ReceiptCanonicalizationError if the payload (or scope/runId/etc.)
 * contains a value JSON cannot losslessly canonicalize.
 */
export async function signReceipt(
  input: SignReceiptInput,
  key: string,
): Promise<SignedReceipt> {
  if (!key) throw new Error("signReceipt: empty signing key")
  const issuedAt = input.issuedAt ?? new Date().toISOString()
  const base: SignedReceiptPayload = {
    v: RECEIPT_SCHEMA_VERSION,
    keyId: input.keyId ?? "default",
    runId: input.runId,
    scope: { allowedMethods: [...input.scope.allowedMethods] },
    payload: input.payload,
    issuedAt,
  }
  const cryptoKey = await importHmacKey(key)
  const sig = await hmacHex(cryptoKey, canonicalJSON(base))
  return { ...base, alg: ALG, sig }
}

/**
 * Verify a SignedReceipt. Returns true iff:
 *   - alg is supported
 *   - v matches the current schema version
 *   - MAC over canonical JSON of (everything except `alg` and `sig`) matches
 *
 * Uses crypto.subtle.verify (constant-time at the platform level) instead of
 * hand-rolled XOR equality.
 */
export async function verifyReceipt(
  receipt: SignedReceipt,
  key: string,
): Promise<boolean> {
  if (!key) throw new Error("verifyReceipt: empty signing key")
  if (receipt.alg !== ALG) return false
  if (receipt.v !== RECEIPT_SCHEMA_VERSION) return false
  const { alg: _alg, sig, ...rest } = receipt
  const sigBytes = hexToBytes(sig)
  if (!sigBytes) return false
  let message: string
  try {
    message = canonicalJSON(rest)
  } catch {
    // A receipt whose own envelope can't be canonicalized (e.g. tampered with
    // an undefined/NaN/etc.) is treated as invalid rather than throwing.
    return false
  }
  const cryptoKey = await importHmacKey(key)
  return crypto.subtle.verify(
    "HMAC",
    cryptoKey,
    sigBytes,
    new TextEncoder().encode(message),
  )
}
