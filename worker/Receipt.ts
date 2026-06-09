/**
 * Receipt — minimal signed envelope around a capa-style { result, evidence } pair
 * (or any JSON payload) so the receipt is verifiable by a third party that
 * shares the signing key.
 *
 * Why: capa SPEC.md explicitly lists "Tamper-proof evidence" under
 * non-guarantees (v0). This wrapper is the simplest practical fix: HMAC-SHA256
 * over the canonical JSON of (payload, issuedAt, runId, scope), with a dev key
 * read from env (RECEIPT_SIGNING_KEY).
 *
 * This is intentionally not full PKI. It's enough to:
 *   - detect tampering of the evidence post-hoc
 *   - bind a receipt to a specific run/scope
 *   - be verified offline by anyone holding the dev key
 *
 * In production you'd swap HMAC for an asymmetric signature (Ed25519 via Web
 * Crypto). The envelope shape stays the same.
 */

export type SignedReceiptPayload = {
  /** Run id that produced this receipt — ties it to a Loader execution. */
  runId: string
  /** Allowed methods used during the run, for auditability. */
  scope: { allowedMethods: readonly string[] }
  /** The capa-style envelope (or any JSON value). */
  payload: unknown
  /** ISO timestamp of signing. */
  issuedAt: string
}

export type SignedReceipt = SignedReceiptPayload & {
  /** Algorithm — only "HMAC-SHA256" supported in v0. */
  alg: "HMAC-SHA256"
  /** Hex-encoded MAC over canonical JSON of SignedReceiptPayload. */
  sig: string
}

const ALG: SignedReceipt["alg"] = "HMAC-SHA256"

/**
 * Canonical JSON: stable key ordering at every object level. Required so the
 * MAC is reproducible across runtimes / language stacks.
 */
export function canonicalJSON(v: unknown): string {
  return JSON.stringify(sortKeys(v))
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

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message))
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

/**
 * Sign an arbitrary payload. `key` is a shared secret. In lab the convention is
 * RECEIPT_SIGNING_KEY from env, but any string is fine for the function itself.
 */
export async function signReceipt(
  input: Omit<SignedReceiptPayload, "issuedAt"> & { issuedAt?: string },
  key: string,
): Promise<SignedReceipt> {
  if (!key) throw new Error("signReceipt: empty signing key")
  const issuedAt = input.issuedAt ?? new Date().toISOString()
  const base: SignedReceiptPayload = {
    runId: input.runId,
    scope: { allowedMethods: [...input.scope.allowedMethods] },
    payload: input.payload,
    issuedAt,
  }
  const sig = await hmacHex(key, canonicalJSON(base))
  return { ...base, alg: ALG, sig }
}

/**
 * Verify a SignedReceipt. Returns true iff:
 *   - alg is supported
 *   - MAC over canonical JSON of (everything except `alg` and `sig`) matches
 */
export async function verifyReceipt(
  receipt: SignedReceipt,
  key: string,
): Promise<boolean> {
  if (!key) throw new Error("verifyReceipt: empty signing key")
  if (receipt.alg !== ALG) return false
  const { alg: _alg, sig, ...rest } = receipt
  const expected = await hmacHex(key, canonicalJSON(rest))
  return constantTimeEqual(expected, sig)
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}
