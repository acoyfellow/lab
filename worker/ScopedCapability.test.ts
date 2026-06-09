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
    // The returned value is a plain object (no callable members), so it
    // passes through unchanged after re-wrap inspection.
    expect(out.result).toBe("secret")
  })

  test("invoking an allowed path that doesn't resolve to a function throws TypeError", () => {
    const mock = { charges: { create: 42 as any } }
    const scoped = scopeCapability(mock as any, ["charges.create"])
    expect(() => (scoped as any).charges.create()).toThrow(TypeError)
  })

  // ---- hardening tests (red-team fixes) ----------------------------------

  test("[T1.4] construct trap denies `new scoped.x()`", () => {
    const mock = { thing: { ctor: function () {} } }
    const scoped = scopeCapability(mock as any, ["thing.ctor"])
    // Construct denied even when the path is allowed — capa surfaces methods,
    // not constructors. The deny is structural, not conditional on the allow-list.
    expect(() => new (scoped as any).thing.ctor()).toThrow(ScopedCapabilityDenied)
  })

  test("[T1.4] construct trap denies `new scoped()` at root too", () => {
    const mock = {}
    const scoped = scopeCapability(mock as any, [])
    expect(() => new (scoped as any)()).toThrow(ScopedCapabilityDenied)
  })

  test("[T2.6] dotted key as a single property does NOT collide with allow-list", () => {
    // Underlying object has a literal `a.b` key; allow-list grants `a.b`
    // (meaning `proxy.a.b()`). The proxy MUST refuse to descend into
    // `proxy["a.b"]` so the literal can never be reached via the dotted name.
    const mock = {
      "a.b": () => "literal-key",
      a: { b: () => "nested" },
    } as any
    const scoped = scopeCapability(mock, ["a.b"])
    // `proxy.a.b()` is the legitimate allowed path -> dispatches the nested fn.
    expect((scoped as any).a.b()).toBe("nested")
    // `proxy["a.b"]` returns undefined (segment containing `.` is rejected at get).
    expect((scoped as any)["a.b"]).toBeUndefined()
  })

  test("[T2.6] scopeCapability rejects allow-list entries with empty segments", () => {
    expect(() => scopeCapability({} as any, [".a"])).toThrow(TypeError)
    expect(() => scopeCapability({} as any, ["a..b"])).toThrow(TypeError)
    expect(() => scopeCapability({} as any, ["a."])).toThrow(TypeError)
    expect(() => scopeCapability({} as any, [""])).toThrow(TypeError)
  })

  test("[T2.7] `then` returns undefined — awaiting the proxy is inert", async () => {
    const mock = { charges: { create: async () => ({ result: "ok" }) } }
    const scoped = scopeCapability(mock as any, ["charges.create"])
    // Reading `.then` MUST be undefined — otherwise `await scoped` would invoke
    // apply against path "then" (denied) and throw at await time, which is a
    // confusing failure mode and a fingerprint surface.
    expect((scoped as any).then).toBeUndefined()
    expect((scoped as any).charges.then).toBeUndefined()
    // `await scoped` resolves to the proxy itself (not a thenable), and the
    // proxy is still usable afterwards.
    const awaited: any = await (scoped as any)
    expect(typeof awaited.charges.create).toBe("function")
  })

  test("[T2.7] Symbol.* coercion paths return undefined", () => {
    const mock = { x: () => "ok" }
    const scoped = scopeCapability(mock as any, ["x"])
    expect((scoped as any)[Symbol.iterator]).toBeUndefined()
    expect((scoped as any)[Symbol.asyncIterator]).toBeUndefined()
    expect((scoped as any)[Symbol.toPrimitive]).toBeUndefined()
    expect((scoped as any)[Symbol.toStringTag]).toBeUndefined()
  })

  test("[T1.2] returned function is re-wrapped — calling it is denied", async () => {
    // Allowed method returns a callable. Without re-wrap, the caller could
    // invoke the returned function outside the allow-list (path = "").
    const mock = {
      getHandler: () => {
        return function dangerous(_x: number) {
          return "should-be-unreachable"
        }
      },
    }
    const scoped = scopeCapability(mock as any, ["getHandler"])
    const handler: any = (scoped as any).getHandler()
    // The returned handler is a re-wrapped proxy. Calling it directly is
    // denied because its allow-list is empty.
    expect(() => handler(1)).toThrow(ScopedCapabilityDenied)
  })

  test("[T1.2] returned class-instance has its methods re-wrapped (denied)", async () => {
    class Receipt {
      tamper() {
        return "owned"
      }
    }
    const mock = {
      getReceipt: () => new Receipt(),
    }
    const scoped = scopeCapability(mock as any, ["getReceipt"])
    const out: any = (scoped as any).getReceipt()
    // out is re-wrapped (non-plain prototype). Any method dispatch is denied.
    expect(() => out.tamper()).toThrow(ScopedCapabilityDenied)
  })

  test("[T1.2] returned plain data object passes through unchanged", async () => {
    const mock = {
      charges: {
        create: async () => ({ id: "ch_1", amount: 100, evidence: { verdict: "pass" } }),
      },
    }
    const scoped = scopeCapability(mock as any, ["charges.create"])
    const out: any = await (scoped as any).charges.create()
    // Plain data — round-trips JSON.stringify cleanly — passes through.
    expect(out.id).toBe("ch_1")
    expect(out.evidence.verdict).toBe("pass")
  })

  test("[T1.2] returned promise resolving to a callable: callable is re-wrapped", async () => {
    const mock = {
      getHandlerAsync: async () => {
        return function dangerous() {
          return "owned"
        }
      },
    }
    const scoped = scopeCapability(mock as any, ["getHandlerAsync"])
    const handler: any = await (scoped as any).getHandlerAsync()
    expect(() => handler()).toThrow(ScopedCapabilityDenied)
  })
})
