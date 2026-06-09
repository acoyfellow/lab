import { describe, test, expect } from "bun:test"
import {
  signReceipt,
  verifyReceipt,
  canonicalJSON,
  ReceiptCanonicalizationError,
  RECEIPT_SCHEMA_VERSION,
} from "./Receipt"

const KEY = "dev-only-key-do-not-use-in-prod"

describe("Receipt", () => {
  test("sign + verify roundtrip", async () => {
    const r = await signReceipt(
      {
        runId: "run_123",
        scope: { allowedMethods: ["charges.create"] },
        payload: { result: { id: "ch_1" }, evidence: { verdict: "pass" } },
      },
      KEY,
    )
    expect(r.alg).toBe("HMAC-SHA256")
    expect(r.v).toBe(RECEIPT_SCHEMA_VERSION)
    expect(r.keyId).toBe("default")
    expect(typeof r.sig).toBe("string")
    expect(r.sig.length).toBeGreaterThan(0)
    expect(await verifyReceipt(r, KEY)).toBe(true)
  })

  test("sign honors explicit keyId", async () => {
    const r = await signReceipt(
      {
        runId: "run_123",
        keyId: "prod-2026-q2",
        scope: { allowedMethods: ["a"] },
        payload: { x: 1 },
      },
      KEY,
    )
    expect(r.keyId).toBe("prod-2026-q2")
    expect(await verifyReceipt(r, KEY)).toBe(true)
  })

  test("verify fails with wrong key", async () => {
    const r = await signReceipt(
      {
        runId: "run_123",
        scope: { allowedMethods: ["a"] },
        payload: { x: 1 },
      },
      KEY,
    )
    expect(await verifyReceipt(r, "different-key")).toBe(false)
  })

  test("verify fails on tampered payload", async () => {
    const r = await signReceipt(
      {
        runId: "run_123",
        scope: { allowedMethods: ["charges.create"] },
        payload: { result: { id: "ch_1" }, evidence: { verdict: "pass" } },
      },
      KEY,
    )
    const tampered = {
      ...r,
      payload: { result: { id: "ch_evil" }, evidence: { verdict: "pass" } },
    }
    expect(await verifyReceipt(tampered, KEY)).toBe(false)
  })

  test("verify fails on tampered scope", async () => {
    const r = await signReceipt(
      {
        runId: "run_123",
        scope: { allowedMethods: ["charges.create"] },
        payload: { ok: true },
      },
      KEY,
    )
    const tampered = { ...r, scope: { allowedMethods: ["customers.delete"] } }
    expect(await verifyReceipt(tampered, KEY)).toBe(false)
  })

  test("verify fails on tampered keyId", async () => {
    const r = await signReceipt(
      { runId: "x", keyId: "k1", scope: { allowedMethods: [] }, payload: {} },
      KEY,
    )
    const tampered = { ...r, keyId: "k2" }
    expect(await verifyReceipt(tampered, KEY)).toBe(false)
  })

  test("verify fails on unsupported alg", async () => {
    const r = await signReceipt(
      { runId: "x", scope: { allowedMethods: [] }, payload: {} },
      KEY,
    )
    const bad = { ...r, alg: "NONE" as any }
    expect(await verifyReceipt(bad, KEY)).toBe(false)
  })

  test("verify fails on wrong schema version", async () => {
    const r = await signReceipt(
      { runId: "x", scope: { allowedMethods: [] }, payload: {} },
      KEY,
    )
    const bad = { ...r, v: 999 as any }
    expect(await verifyReceipt(bad, KEY)).toBe(false)
  })

  test("canonicalJSON is key-stable", () => {
    const a = canonicalJSON({ b: 1, a: 2, c: { y: 1, x: 2 } })
    const b = canonicalJSON({ c: { x: 2, y: 1 }, a: 2, b: 1 })
    expect(a).toBe(b)
  })

  test("empty signing key throws", async () => {
    await expect(
      signReceipt({ runId: "x", scope: { allowedMethods: [] }, payload: {} }, ""),
    ).rejects.toThrow(/empty signing key/)
  })

  // ---- canonicalization rejection tests (red-team T1.3) ------------------

  test("[T1.3] rejects undefined in payload (would silently drop)", () => {
    expect(() => canonicalJSON({ a: undefined })).toThrow(ReceiptCanonicalizationError)
    // Two payloads that JSON would otherwise coerce identically:
    // {a: undefined, b: 1} -> {"b":1} ; {b: 1} -> {"b":1}
    // We refuse the first so the collision is impossible.
  })

  test("[T1.3] rejects NaN and Infinity (would coerce to null)", () => {
    expect(() => canonicalJSON({ x: NaN })).toThrow(ReceiptCanonicalizationError)
    expect(() => canonicalJSON({ x: Infinity })).toThrow(ReceiptCanonicalizationError)
    expect(() => canonicalJSON({ x: -Infinity })).toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] rejects BigInt (JSON.stringify would throw)", () => {
    expect(() => canonicalJSON({ x: 1n })).toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] rejects Date (toJSON would silently transform)", () => {
    expect(() => canonicalJSON({ at: new Date() })).toThrow(ReceiptCanonicalizationError)
    // The Receipt header documents this — callers must pre-serialize Dates
    // to ISO strings explicitly.
  })

  test("[T1.3] rejects custom toJSON shapes (silent re-shape would defeat the MAC)", () => {
    const obj = {
      _v: 1,
      toJSON() {
        return { _v: 2 }
      },
    }
    expect(() => canonicalJSON({ obj })).toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] rejects Symbol values and Symbol-keyed properties", () => {
    expect(() => canonicalJSON({ x: Symbol("oops") })).toThrow(ReceiptCanonicalizationError)
    const sym = Symbol("k")
    const o: any = { a: 1 }
    o[sym] = 2
    expect(() => canonicalJSON(o)).toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] rejects function values", () => {
    expect(() => canonicalJSON({ x: () => 1 })).toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] rejects non-plain object containers (Map, Set, class instance)", () => {
    expect(() => canonicalJSON({ x: new Map() })).toThrow(ReceiptCanonicalizationError)
    expect(() => canonicalJSON({ x: new Set() })).toThrow(ReceiptCanonicalizationError)
    class Foo {
      bar = 1
    }
    expect(() => canonicalJSON({ x: new Foo() })).toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] signReceipt surfaces canonicalization rejection", async () => {
    await expect(
      signReceipt(
        { runId: "x", scope: { allowedMethods: [] }, payload: { a: undefined } },
        KEY,
      ),
    ).rejects.toThrow(ReceiptCanonicalizationError)
  })

  test("[T1.3] undefined-vs-missing-key collision is impossible (both rejected)", () => {
    // The point: if undefined were silently dropped, these two would produce
    // identical signed bytes despite being semantically different.
    expect(() => canonicalJSON({ a: 1, b: undefined })).toThrow(ReceiptCanonicalizationError)
    // {a: 1} alone is canonicalizable and produces "{"a":1}". Without the
    // rejection above, the prior payload would also produce "{"a":1}".
    expect(canonicalJSON({ a: 1 })).toBe('{"a":1}')
  })

  test("accepts plain object payloads with finite numbers, strings, bools, nulls, arrays, null", () => {
    const payload = {
      a: 1,
      b: "hi",
      c: true,
      d: null,
      e: [1, 2, { x: "y" }],
      f: 0,
      g: -0.5,
    }
    expect(() => canonicalJSON(payload)).not.toThrow()
  })

  test("[T2.8] verify uses crypto.subtle.verify (rejects malformed hex sig cleanly)", async () => {
    const r = await signReceipt(
      { runId: "x", scope: { allowedMethods: [] }, payload: {} },
      KEY,
    )
    // Odd-length sig is unparseable as bytes; verify should return false,
    // not throw, since constantTimeEqual is gone.
    const bad = { ...r, sig: "abc" }
    expect(await verifyReceipt(bad, KEY)).toBe(false)
    const bad2 = { ...r, sig: "zz" + r.sig.slice(2) }
    expect(await verifyReceipt(bad2, KEY)).toBe(false)
  })
})
