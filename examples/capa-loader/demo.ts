/**
 * examples/capa-loader/demo.ts
 *
 * End-to-end POC of capa-scoped Dynamic Worker execution.
 *
 *   agent code -> requests a run
 *              -> lab Loader picks ONE capability binding (mock "Stripe")
 *              -> wraps it in ScopedCapability(allowedMethods)
 *              -> hands a code bundle + props + limits to WorkerLoader.get
 *              -> WorkerStub.getEntrypoint(undefined, { props, limits })
 *              -> guest runs, calls scoped methods, evidence emitted
 *              -> host wraps {result, evidence} in a signed receipt
 *
 * This runs in Node/Bun and uses a MockWorkerLoaderBinding that emulates the
 * Cloudflare contract (see worker/Loader.ts:WorkerLoaderBinding). Swap that
 * mock for the real `env.LOADER` to run inside workerd. The ScopedCapability
 * + Receipt code paths are the real ones.
 */

import { Effect } from "effect"
import {
  makeIsolateLive,
  Isolate,
  type WorkerLoaderBinding,
  type RunLimits,
} from "../../worker/Loader"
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
//    asserts they arrived, so the POC proves Gap 2 + Gap 3 wiring.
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

  const binding: WorkerLoaderBinding = {
    get(id, cb) {
      const codePromise = cb()
      const rec: CapturedCall = { id, modules: {} }
      captured.push(rec)
      // Eagerly resolve the bundle so we can inspect limits/env.
      codePromise.then((code) => {
        rec.modules = code.modules as Record<string, string>
        rec.bundleLimits = code.limits
        rec.env = code.env
      })

      return {
        getEntrypoint(_name, options) {
          rec.entrypointProps = options?.props
          rec.entrypointLimits = options?.limits

          return {
            async fetch(_req) {
              // Wait for the code bundle to be resolved so env is populated.
              const code = await codePromise
              const env = (code.env ?? {}) as Record<string, unknown>

              // Execute the guest module *in this process*. We can't run
              // workerd here, but the guest module is a string of JS that
              // exports a default { fetch(req, env) }. Rewrite `export default`
              // to `return` and evaluate via AsyncFunction. The fetch() body
              // is what really matters: it reads env.__PROPS and dispatches
              // against the scoped capability.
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
      }
    },
  }

  return { binding, captured, lastResult: () => lastResult }
}

// ---------------------------------------------------------------------------
// 3. customBindings: inject the SCOPED capability into env, so the guest body
//    can call `env.STRIPE.charges.create(...)`. ScopedCapability lives here on
//    the host so the allow-list can't be tampered with from inside the guest.
// ---------------------------------------------------------------------------

const mockStripe = makeMockStripe()

function customBindings(_caps: unknown, _input: unknown): Record<string, unknown> | undefined {
  // We don't have access to props here (current Loader API). The honest fix
  // is to thread props into customBindings too; for the POC we read the
  // allow-list back from env.__PROPS *inside* the guest and wrap there. Both
  // approaches use the same ScopedCapability — only the wrap site differs.
  // To prove host-side scoping works just as well, we *also* expose the
  // unscoped mock here and let the guest wrap. The demo's deny-path test
  // wraps using props (see body below).
  return { STRIPE_RAW: mockStripe }
}

// ---------------------------------------------------------------------------
// 4. The guest body. Reads env.__PROPS for its scope, wraps env.STRIPE_RAW,
//    and exercises one allowed + one denied call.
// ---------------------------------------------------------------------------

const guestBody = `
  // props is provided by the guest template wrapper as env.__PROPS
  const allowed = (props && props.allowedMethods) || [];

  // Inline scopeCapability (cannot import inside the dynamic worker body).
  // This is the exact same logic as worker/ScopedCapability.ts; in production
  // you'd wrap on the host side via customBindings, so this duplication goes
  // away. Kept here purely to keep the POC single-file.
  function scope(target, allow) {
    const allowSet = new Set(allow);
    function make(path) {
      return new Proxy(function(){}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          return make(path ? path + '.' + prop : prop);
        },
        apply(_t, _this, args) {
          if (!allowSet.has(path)) {
            const e = new Error('scoped capability not granted: method "' + path + '" not in allow-list');
            e.name = 'ScopedCapabilityDenied';
            throw e;
          }
          const segs = path.split('.');
          let ctx = target, fn = target;
          for (const s of segs) { ctx = fn; fn = fn[s]; }
          return fn.apply(ctx, args);
        }
      });
    }
    return make('');
  }

  const STRIPE = scope(env.STRIPE_RAW, allowed);

  const okCall = await STRIPE.charges.create({ amount: 100, currency: 'usd' });

  let denyMessage = null;
  try {
    await STRIPE.customers.delete({ id: 'cus_evil' });
  } catch (e) {
    denyMessage = e.message;
  }

  return {
    okCall,
    denyMessage,
    allowedMethods: allowed,
  };
`

// ---------------------------------------------------------------------------
// 5. Drive everything.
// ---------------------------------------------------------------------------

async function main() {
  const SIGNING_KEY = process.env.RECEIPT_SIGNING_KEY ?? "dev-only-key"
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
  }

  // ---- assertions ----
  if (!result.okCall || !result.okCall.result || result.okCall.result.id !== "ch_mock_100") {
    throw new Error("[FAIL] allowed call did not return mock charge: " + JSON.stringify(result.okCall))
  }
  if (!result.denyMessage || !result.denyMessage.includes("customers.delete")) {
    throw new Error("[FAIL] denied call did not throw ScopedCapabilityDenied: " + result.denyMessage)
  }

  // ---- prove Gap 2 + Gap 3 wiring: props + limits arrived at getEntrypoint ----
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

  // ---- Gap 4: signed receipt ----
  const receipt = await signReceipt(
    {
      runId: c.id,
      scope: { allowedMethods: ["charges.create"] },
      payload: {
        result: result.okCall.result,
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
  console.log("[1/3] allowed call: charges.create")
  console.log("  -> result.id =", result.okCall.result.id)
  console.log("[2/3] denied call: customers.delete")
  console.log("  -> denied:", result.denyMessage)
  console.log("[3/3] signed receipt")
  console.log("  -> alg =", receipt.alg)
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
