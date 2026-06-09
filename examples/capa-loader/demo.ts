/**
 * examples/capa-loader/demo.ts
 *
 * End-to-end POC of capa-scoped Dynamic Worker execution.
 *
 *   agent code -> requests a run
 *              -> lab Loader picks ONE capability binding (mock "Stripe")
 *              -> wraps it in ScopedCapability(allowedMethods) HOST-SIDE
 *              -> hands a code bundle + props + limits to WorkerLoader.get
 *              -> WorkerStub.getEntrypoint(undefined, { props, limits })
 *              -> guest runs, calls scoped methods, evidence emitted
 *              -> host wraps {result, evidence} in a signed receipt
 *
 * SECURITY NOTE (post red-team hardening, 2026-06-09).
 *
 * The previous version of this demo also exposed `STRIPE_RAW` (the unwrapped
 * binding) in env, and the guest body wrapped it inline. That made the
 * allow-list opt-in: a guest could simply ignore the wrapper and dispatch
 * directly against the raw binding. We no longer do that. The host's
 * customBindings factory is the ONLY wrap site — `env.STRIPE` is always the
 * ScopedCapability proxy. There is no `STRIPE_RAW` anywhere on the env
 * surface. The guest body has no way to obtain the raw binding.
 *
 * This runs in Node/Bun and uses a MockWorkerLoaderBinding that emulates the
 * Cloudflare contract. Swap that mock for the real `env.LOADER` to run inside
 * workerd. The ScopedCapability + Receipt code paths are the real ones.
 *
 * Limits / true isolate boundary are NOT verified in this demo — the mock
 * runs the guest as an AsyncFunction in-process. See examples/capa-loader/README.md
 * "What is NOT validated" + the documented `wrangler dev` TODO.
 */

import { Effect } from "effect"
import {
  makeIsolateLive,
  Isolate,
  type WorkerLoaderBinding,
  type RunLimits,
  type RunProps,
} from "../../worker/Loader"
import { scopeCapability } from "../../worker/ScopedCapability"
import { signReceipt, verifyReceipt } from "../../worker/Receipt"

// ---------------------------------------------------------------------------
// 1. Mock capability (stand-in for capa-stripe). Same { result, evidence } shape.
// ---------------------------------------------------------------------------

type CapaEnvelope<T> = {
  result: T | null
  evidence: {
    capability: string
    operationId: string
    namespace: string
    method: string
    http: string
    path: string
    risk: "low" | "medium" | "high"
    startedAt: string
    durationMs: number
    act: { request: { method: string; url: string }; status: number }
    assert: Array<{ kind: string; expected: unknown; actual: unknown; passed: boolean }>
    verdict: "pass" | "fail"
  }
}

function makeMockStripe() {
  return {
    charges: {
      async create(args: { amount: number; currency: string }): Promise<CapaEnvelope<{ id: string; amount: number; currency: string }>> {
        const startedAt = new Date().toISOString()
        const result = { id: `ch_mock_${args.amount}`, amount: args.amount, currency: args.currency }
        return {
          result,
          evidence: {
            capability: "mock-stripe",
            operationId: "PostCharges",
            namespace: "charges",
            method: "create",
            http: "POST",
            path: "/v1/charges",
            risk: "high",
            startedAt,
            durationMs: 1,
            act: { request: { method: "POST", url: "https://api.stripe.test/v1/charges" }, status: 200 },
            assert: [{ kind: "httpStatus", expected: "2xx", actual: 200, passed: true }],
            verdict: "pass",
          },
        }
      },
    },
    customers: {
      async delete(_args: { id: string }): Promise<CapaEnvelope<{ deleted: boolean }>> {
        // Should never be reached in this demo — denied by scope.
        throw new Error("customers.delete should not have been dispatched")
      },
    },
  }
}

// ---------------------------------------------------------------------------
// 2. MockWorkerLoaderBinding — emulates the Cloudflare WorkerLoader contract.
//
//    Critically, it captures the props + limits passed to getEntrypoint and
//    asserts they arrived, and inspects env to prove there is no unwrapped
//    capability binding exposed.
// ---------------------------------------------------------------------------

type CapturedCall = {
  id: string
  modules: Record<string, string>
  bundleLimits?: RunLimits
  entrypointProps?: unknown
  entrypointLimits?: RunLimits
  env?: Record<string, unknown>
}

function makeMockLoader(): { binding: WorkerLoaderBinding; captured: CapturedCall[]; lastResult: () => unknown } {
  const captured: CapturedCall[] = []
  let lastResult: unknown = null

  const binding = {
    get(id: string | null, cb: () => Promise<any>) {
      const codePromise = cb()
      const rec: CapturedCall = { id: id ?? "<null>", modules: {} }
      captured.push(rec)
      // Eagerly resolve the bundle so we can inspect limits/env.
      codePromise.then((code: any) => {
        rec.modules = code.modules as Record<string, string>
        rec.bundleLimits = code.limits
        rec.env = code.env
      })

      return {
        getEntrypoint(_name: string | undefined, options?: { props?: unknown; limits?: RunLimits }) {
          rec.entrypointProps = options?.props
          rec.entrypointLimits = options?.limits

          return {
            async fetch(_req: Request | string) {
              // Wait for the code bundle to be resolved so env is populated.
              const code = await codePromise
              const env = (code.env ?? {}) as Record<string, unknown>

              // Execute the guest module *in this process*. We can't run
              // workerd here, but the guest module is a string of JS that
              // exports a default { fetch(req, env) }. Rewrite `export default`
              // to `return` and evaluate via AsyncFunction. The fetch() body
              // is what really matters: it dispatches against the scoped
              // capability that the HOST already injected into env.
              const mainSrc = (code.modules["main.js"] as string).replace(
                /export\s+default\s+/,
                "return ",
              )
              // eslint-disable-next-line @typescript-eslint/no-implied-eval
              const factory = new Function(mainSrc) as () => {
                fetch: (r: Request, env: any) => Promise<Response>
              }
              const handler = factory()
              const res = await handler.fetch(new Request("http://x/"), env)
              const body = (await res.clone().json()) as { ok: boolean; result?: unknown; error?: string }
              lastResult = body
              return res
            },
          }
        },
        // Stub the other WorkerStub members so the type-cast below is honest.
        getDurableObjectClass() {
          throw new Error("mock loader: getDurableObjectClass not implemented")
        },
      }
    },
    load() {
      throw new Error("mock loader: load() not implemented")
    },
  }

  return { binding: binding as unknown as WorkerLoaderBinding, captured, lastResult: () => lastResult }
}

// ---------------------------------------------------------------------------
// 3. customBindings: HOST-SIDE scope wrap. This is the only legitimate site
//    where a capa-style binding may be exposed to the guest. We MUST NOT
//    return the raw mockStripe here — `props.allowedMethods` is what gates
//    the surface, and the wrap happens here so the guest can never see
//    anything else.
// ---------------------------------------------------------------------------

const mockStripe = makeMockStripe()

function customBindings(
  _caps: unknown,
  _input: unknown,
  props: RunProps | undefined,
): Record<string, unknown> | undefined {
  const allowed = (props?.allowedMethods ?? []) as readonly string[]
  return {
    STRIPE: scopeCapability(mockStripe as any, allowed),
  }
}

// ---------------------------------------------------------------------------
// 4. The guest body. Just calls `env.STRIPE.<method>(...)`. No inline scope
//    helper — the host already wrapped it. Allow-list enforcement is
//    structural, not "please play by the rules".
// ---------------------------------------------------------------------------

const guestBody = `
  // env.STRIPE is the ScopedCapability proxy. There is no env.STRIPE_RAW.
  // env.__PROPS is informational (mirrors what the host saw).
  const allowed = (env.__PROPS && env.__PROPS.allowedMethods) || [];

  const okCall = await env.STRIPE.charges.create({ amount: 100, currency: 'usd' });

  let denyMessage = null;
  try {
    await env.STRIPE.customers.delete({ id: 'cus_evil' });
  } catch (e) {
    denyMessage = e.message;
  }

  // Belt-and-braces: confirm the guest cannot see a raw binding under any
  // alternative name. If a future refactor leaks one, this will surface it.
  const envKeys = Object.keys(env).sort();

  return {
    okCall,
    denyMessage,
    allowedMethods: allowed,
    envKeys,
  };
`

// ---------------------------------------------------------------------------
// 5. Drive everything.
// ---------------------------------------------------------------------------

async function main() {
  const SIGNING_KEY = process.env.RECEIPT_SIGNING_KEY ?? "dev-only-key"
  const SIGNING_KEY_ID = process.env.RECEIPT_SIGNING_KEY_ID ?? "demo-hmac-v1"
  if (SIGNING_KEY === "dev-only-key") {
    console.log("(using default RECEIPT_SIGNING_KEY=dev-only-key; override in env for real use)\n")
  }

  const { binding, captured } = makeMockLoader()
  const isolateLive = makeIsolateLive(binding, undefined, undefined, customBindings)

  const program = Effect.gen(function* () {
    const isolate = yield* Isolate
    const result = yield* isolate.run(
      guestBody,
      undefined,
      undefined,
      undefined,
      {
        props: { allowedMethods: ["charges.create"] },
        limits: { cpuMs: 50, subRequests: 3 },
      },
    )
    return result
  }).pipe(Effect.provide(isolateLive))

  const result = (await Effect.runPromise(program)) as {
    okCall: CapaEnvelope<{ id: string; amount: number }>
    denyMessage: string | null
    allowedMethods: string[]
    envKeys: string[]
  }

  // ---- assertions ----
  if (!result.okCall || !result.okCall.result || result.okCall.result.id !== "ch_mock_100") {
    throw new Error("[FAIL] allowed call did not return mock charge: " + JSON.stringify(result.okCall))
  }
  if (!result.denyMessage || !result.denyMessage.includes("customers.delete")) {
    throw new Error("[FAIL] denied call did not throw ScopedCapabilityDenied: " + result.denyMessage)
  }
  // The headline guarantee: NO raw binding is reachable from the guest.
  if (result.envKeys.includes("STRIPE_RAW")) {
    throw new Error("[FAIL] raw capability leaked into env: " + JSON.stringify(result.envKeys))
  }
  if (!result.envKeys.includes("STRIPE")) {
    throw new Error("[FAIL] scoped STRIPE binding missing from env: " + JSON.stringify(result.envKeys))
  }

  // ---- prove props + limits arrived at getEntrypoint ----
  if (captured.length !== 1) {
    throw new Error(`[FAIL] expected 1 captured loader.get call, got ${captured.length}`)
  }
  const c = captured[0]
  const props = c.entrypointProps as { allowedMethods?: string[] } | undefined
  if (!props || props.allowedMethods?.[0] !== "charges.create") {
    throw new Error("[FAIL] props.allowedMethods did not reach getEntrypoint: " + JSON.stringify(props))
  }
  if (c.entrypointLimits?.cpuMs !== 50 || c.entrypointLimits?.subRequests !== 3) {
    throw new Error("[FAIL] limits did not reach getEntrypoint: " + JSON.stringify(c.entrypointLimits))
  }
  if (c.bundleLimits?.cpuMs !== 50 || c.bundleLimits?.subRequests !== 3) {
    throw new Error("[FAIL] limits did not reach the code bundle: " + JSON.stringify(c.bundleLimits))
  }

  // ---- signed receipt (host-internal integrity check; see Receipt.ts header) ----
  const receipt = await signReceipt(
    {
      runId: c.id,
      keyId: SIGNING_KEY_ID,
      scope: { allowedMethods: ["charges.create"] },
      payload: {
        result: result.okCall.result,
        // evidence.startedAt is an ISO string, not a Date — already
        // canonicalizable, so signing succeeds. Receipt rejects raw Dates
        // on purpose.
        evidence: result.okCall.evidence,
        denied: { method: "customers.delete", message: result.denyMessage },
      },
    },
    SIGNING_KEY,
  )

  const verifyOk = await verifyReceipt(receipt, SIGNING_KEY)
  const verifyWrong = await verifyReceipt(receipt, "wrong-key")
  const tampered = { ...receipt, payload: { ...(receipt.payload as object), result: { id: "ch_evil" } } }
  const verifyTamp = await verifyReceipt(tampered, SIGNING_KEY)

  if (!verifyOk || verifyWrong || verifyTamp) {
    throw new Error(
      `[FAIL] signed-receipt invariants violated: ok=${verifyOk} wrong=${verifyWrong} tampered=${verifyTamp}`,
    )
  }

  // ---- pretty print ----
  console.log("[1/4] allowed call: charges.create")
  console.log("  -> result.id =", result.okCall.result.id)
  console.log("[2/4] denied call: customers.delete")
  console.log("  -> denied:", result.denyMessage)
  console.log("[3/4] env surface (no raw binding leaked)")
  console.log("  -> env keys =", result.envKeys)
  console.log("[4/4] signed receipt")
  console.log("  -> alg   =", receipt.alg)
  console.log("  -> v     =", receipt.v)
  console.log("  -> keyId =", receipt.keyId)
  console.log("  -> runId =", receipt.runId)
  console.log("  -> scope.allowedMethods =", receipt.scope.allowedMethods)
  console.log("  -> verify(correct key) =", verifyOk)
  console.log("  -> verify(wrong key)   =", verifyWrong)
  console.log("  -> verify(tampered)    =", verifyTamp)
  console.log("\nLoader plumbing observed:")
  console.log("  bundle limits     =", c.bundleLimits)
  console.log("  entrypoint props  =", c.entrypointProps)
  console.log("  entrypoint limits =", c.entrypointLimits)

  console.log("\nOK")
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
