import { describe, test, expect } from "bun:test"
import { signReceipt, verifyReceipt, canonicalJSON } from "./Receipt"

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
    expect(typeof r.sig).toBe("string")
    expect(r.sig.length).toBeGreaterThan(0)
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

  test("verify fails on unsupported alg", async () => {
    const r = await signReceipt(
      { runId: "x", scope: { allowedMethods: [] }, payload: {} },
      KEY,
    )
    const bad = { ...r, alg: "NONE" as any }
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
})
