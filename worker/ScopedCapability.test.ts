import { describe, test, expect } from "bun:test"
import { scopeCapability, ScopedCapabilityDenied, isAllowed } from "./ScopedCapability"

describe("ScopedCapability", () => {
  test("allows method on the allow-list", async () => {
    const mock = {
      charges: {
        create: async (args: { amount: number }) => ({
          result: { id: "ch_1", amount: args.amount },
          evidence: { verdict: "pass" as const },
        }),
      },
    }
    const scoped = scopeCapability(mock as any, ["charges.create"])
    const out = await scoped.charges.create({ amount: 100 })
    expect(out.result.id).toBe("ch_1")
  })

  test("denies method not on the allow-list with a typed error", () => {
    const mock = {
      charges: { create: async () => ({}) },
      customers: { delete: async () => ({}) },
    }
    const scoped = scopeCapability(mock as any, ["charges.create"])

    // sync access is fine — the proxy resolves lazily
    const fn = scoped.customers.delete
    expect(typeof fn).toBe("function")

    let caught: unknown
    try {
      fn()
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(ScopedCapabilityDenied)
    expect((caught as ScopedCapabilityDenied).method).toBe("customers.delete")
    expect((caught as Error).message).toContain("customers.delete")
  })

  test("denies before touching underlying property (no side-effecting getter)", () => {
    let getterTouched = false
    const mock: any = {
      get danger() {
        getterTouched = true
        return { fire: () => "boom" }
      },
    }
    const scoped = scopeCapability(mock, ["safe.method"])
    expect(() => scoped.danger.fire()).toThrow(ScopedCapabilityDenied)
    expect(getterTouched).toBe(false)
  })

  test("isAllowed reflects allow-list membership", () => {
    expect(isAllowed(["a.b"], "a.b")).toBe(true)
    expect(isAllowed(["a.b"], "a.c")).toBe(false)
  })

  test("forwards `this` correctly when method is allowed", async () => {
    const mock = {
      charges: {
        _internal: "secret",
        async create(this: any) {
          return { result: this._internal, evidence: { verdict: "pass" } }
        },
      },
    }
    const scoped = scopeCapability(mock as any, ["charges.create"])
    const out = await scoped.charges.create()
    expect(out.result).toBe("secret")
  })

  test("invoking an allowed path that doesn't resolve to a function throws TypeError", () => {
    const mock = { charges: { create: 42 as any } }
    const scoped = scopeCapability(mock as any, ["charges.create"])
    expect(() => (scoped as any).charges.create()).toThrow(TypeError)
  })
})
