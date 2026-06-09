/**
 * ScopedCapability — generic per-method allow-list wrapper for capa-style capabilities.
 *
 * capa (capabilities/stripe/src/index.ts) exposes hundreds of methods on a single
 * binding (e.g. STRIPE.charges.create, STRIPE.customers.delete). The framework does
 * not enforce a per-method allow-list. This wrapper closes that gap from the caller
 * side: only methods listed in `allowedMethods` may dispatch; anything else throws
 * before the underlying capability is touched.
 *
 * Method addressing uses the same dotted path capa exposes:
 *   "charges.create", "customers.list", "paymentIntents.confirm"
 *
 * This is intentionally outside the capa repo. capa stays generic; lab decides
 * which methods a given dynamic-worker run is allowed to invoke.
 *
 * Failure shape (`ScopedCapabilityDenied`) is a thrown Error subclass so it can be
 * surfaced verbatim by the dynamic worker's catch block, and recognised by lab's
 * Loader (`parseIsolateResponse` already special-cases "capability not granted").
 */

export class ScopedCapabilityDenied extends Error {
  readonly name = "ScopedCapabilityDenied"
  readonly method: string
  constructor(method: string) {
    super(`scoped capability not granted: method "${method}" not in allow-list`)
    this.method = method
  }
}

export type AllowedMethods = readonly string[]

export type AnyCapability = Record<string, unknown>

/**
 * Wrap a capability (e.g. a service-binding RPC stub like STRIPE) so that only
 * methods on the allow-list dispatch. Method paths are dotted, matching how capa
 * surfaces them: `<namespace>.<method>`.
 *
 * Implementation notes:
 *  - We use a recursive Proxy. Namespace access (e.g. `cap.charges`) returns a
 *    sub-proxy that only resolves to a real function if the dotted path is
 *    allowed. Otherwise the call throws ScopedCapabilityDenied.
 *  - We never *read* the underlying property until the caller actually invokes
 *    a function — so we can't be tricked into a side-effecting getter just by
 *    inspecting the proxy.
 *  - Method-existence on the underlying capability is NOT validated here. If
 *    the caller allows "charges.fake", invoking it will fail with whatever the
 *    underlying capability does (TypeError, "not a function", etc). That's
 *    fine for a POC; in production you'd validate against the generated capa
 *    surface at allow-list construction time.
 */
export function scopeCapability<T extends AnyCapability>(
  underlying: T,
  allowedMethods: AllowedMethods,
): T {
  const allow = new Set(allowedMethods)
  return makeProxy(underlying, "", allow) as T
}

function makeProxy(target: unknown, path: string, allow: Set<string>): unknown {
  return new Proxy(function () {}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined
      const next = path ? `${path}.${prop}` : prop
      // Don't reach into the underlying object yet — recurse so namespaces
      // (charges, customers, ...) lazily resolve.
      return makeProxy(target, next, allow)
    },
    apply(_t, _thisArg, args) {
      if (!allow.has(path)) {
        throw new ScopedCapabilityDenied(path)
      }
      // Resolve the real function via the dotted path on the underlying capability.
      const segments = path.split(".")
      let ctx: any = target
      let fn: any = target
      for (const seg of segments) {
        if (fn == null) {
          throw new TypeError(
            `scoped capability method "${path}" not found on underlying capability`,
          )
        }
        ctx = fn
        fn = fn[seg]
      }
      if (typeof fn !== "function") {
        throw new TypeError(
          `scoped capability path "${path}" did not resolve to a function`,
        )
      }
      return fn.apply(ctx, args)
    },
  })
}

/**
 * Check (without dispatching) whether a dotted method path would be allowed.
 * Useful for tests and host-side audit logging.
 */
export function isAllowed(allowedMethods: AllowedMethods, method: string): boolean {
  return allowedMethods.includes(method)
}
