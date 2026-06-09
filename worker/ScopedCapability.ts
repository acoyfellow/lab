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
 * SECURITY MODEL (post red-team hardening, 2026-06-09):
 *  - allow-list keys are dot-separated logical paths. A single property *segment*
 *    must NOT itself contain a `.` — otherwise `scoped["a.b"]()` could collide
 *    with an allow-list entry `"a.b"` reached via `scoped.a.b()`. We reject
 *    segments containing `.` at `get` time (returning undefined and never
 *    constructing a sub-proxy). Allow-list construction also rejects entries
 *    with empty segments.
 *  - The proxy MUST NOT be constructible. `new scoped()` is denied by the
 *    `construct` trap unconditionally — no allowed call path is a constructor.
 *  - Return values that are themselves functions or non-null objects are
 *    re-wrapped in a *fresh* scope with an empty allow-list (effectively
 *    refusing further dispatch). Without this, an allowed method that returns
 *    a callable handed back the underlying object unwrapped, bypassing the
 *    allow-list for any subsequent call.
 *  - The `get` trap returns hard `undefined` for `then`, `Symbol.toPrimitive`,
 *    `Symbol.iterator`, `Symbol.asyncIterator`, etc. so:
 *      a) `await scopedProxy` does NOT trigger `apply` against the bogus path
 *         `"then"`, and
 *      b) string/iterator coercion does not reach into the underlying object.
 *  - `getPrototypeOf` returns null so the proxy looks like a `Object.create(null)`
 *    target to consumers; this prevents prototype-walk based escapes via
 *    inherited symbols we forgot to enumerate. (Belt-and-braces with the
 *    Symbol allow-list block above.)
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
 * Rejects an allow-list entry that contains empty segments (e.g. `".a"`, `"a..b"`,
 * `""`). A method path like `"a.b"` means `proxy.a.b()` — never `proxy["a.b"]()`.
 */
export function scopeCapability<T extends AnyCapability>(
  underlying: T,
  allowedMethods: AllowedMethods,
): T {
  for (const m of allowedMethods) {
    if (typeof m !== "string" || m.length === 0) {
      throw new TypeError(`scopeCapability: invalid allow-list entry ${JSON.stringify(m)}`)
    }
    if (m.split(".").some((s) => s.length === 0)) {
      throw new TypeError(`scopeCapability: allow-list entry has empty segment: ${JSON.stringify(m)}`)
    }
  }
  const allow = new Set(allowedMethods)
  return makeProxy(underlying, "", allow) as T
}

// Properties we never let escape the proxy through `get`. The `apply` trap is
// our only legitimate execution path; everything coercion-y must return
// `undefined` so awaiting / stringifying / iterating the proxy is inert.
const BLOCKED_GET_KEYS = new Set<string | symbol>([
  "then",
  "catch",
  "finally",
  Symbol.toPrimitive,
  Symbol.iterator,
  Symbol.asyncIterator,
  Symbol.toStringTag,
  Symbol.for("nodejs.util.inspect.custom"),
])

function makeProxy(target: unknown, path: string, allow: Set<string>): unknown {
  return new Proxy(function () {}, {
    getPrototypeOf() {
      // Detach from Function.prototype / Object.prototype walks.
      return null
    },
    get(_t, prop) {
      // Block thenable / coercion / iteration paths so awaiting or
      // stringifying the proxy does NOT trigger the apply trap with a
      // bogus method name like "then".
      if (BLOCKED_GET_KEYS.has(prop)) return undefined
      if (typeof prop !== "string") return undefined
      // Reject `.` inside a single property segment — otherwise
      // `proxy["a.b"]()` would collide with allow-list entry `"a.b"`
      // reached via `proxy.a.b()`. Dotted paths are a transport concern
      // for allow-list entries only.
      if (prop.includes(".")) return undefined
      const next = path ? `${path}.${prop}` : prop
      // Don't reach into the underlying object yet — recurse so namespaces
      // (charges, customers, ...) lazily resolve.
      return makeProxy(target, next, allow)
    },
    construct() {
      // `new scoped.anything()` is never legitimate — capa surfaces methods,
      // not constructors. Deny unconditionally so a guest can't smuggle in a
      // constructor-via-proxy hand-off.
      throw new ScopedCapabilityDenied(path || "<root>")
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
      const out = fn.apply(ctx, args)
      // Re-wrap returned functions/objects so they cannot be invoked outside
      // the allow-list. Promises are awaited and their resolved value is
      // wrapped the same way. Primitives pass through unchanged.
      return wrapReturnValue(out)
    },
  })
}

// An empty allow-list — any call against a value wrapped with this throws.
const NO_ALLOW: Set<string> = new Set()

function wrapReturnValue(value: unknown): unknown {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t !== "object" && t !== "function") return value

  // Promise: chain so the resolved value gets wrapped too. Detect via duck-typed
  // `then` because the runtime may hand back foreign promise impls.
  if (
    t === "object" &&
    typeof (value as { then?: unknown }).then === "function"
  ) {
    return (value as Promise<unknown>).then((v) => wrapReturnValue(v))
  }

  // Functions and other objects: re-wrap with an empty allow-list. This means
  // any attempt to invoke a method on the returned object throws
  // ScopedCapabilityDenied with the offending path. We intentionally do NOT
  // expand the caller's allow-list — sub-properties of a returned value were
  // never on the original surface.
  //
  // Plain data containers (POJOs, Arrays, Maps, Sets, Date, typed JSON output)
  // should pass through, otherwise the caller can't actually use the result.
  // We use a structural duck-test: if the object is a "plain" container (no
  // own callable properties and not itself callable), pass it through as-is.
  if (t === "function" || hasCallableShape(value as object)) {
    return makeProxy(value, "", NO_ALLOW)
  }
  return value
}

function hasCallableShape(o: object): boolean {
  // Returns true for any object that exposes a callable own property or whose
  // prototype is something other than Object.prototype / Array.prototype /
  // null (i.e. a class instance with methods). We deliberately walk only own
  // properties to avoid touching getters defined on Object.prototype.
  if (typeof o === "function") return true
  for (const k of Reflect.ownKeys(o)) {
    const desc = Reflect.getOwnPropertyDescriptor(o, k)
    if (!desc) continue
    // A getter could be side-effecting; treat any getter as callable shape.
    if (typeof desc.get === "function") return true
    if (typeof desc.value === "function") return true
  }
  // Class instances with methods inherited from a non-Object prototype:
  const proto = Object.getPrototypeOf(o)
  if (proto && proto !== Object.prototype && proto !== Array.prototype) {
    // Date, Map, Set, Error, etc. — re-wrap so methods are gated.
    return true
  }
  return false
}

/**
 * Check (without dispatching) whether a dotted method path would be allowed.
 * Useful for tests and host-side audit logging.
 */
export function isAllowed(allowedMethods: AllowedMethods, method: string): boolean {
  return allowedMethods.includes(method)
}
