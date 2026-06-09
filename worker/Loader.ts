import { Data, Effect, Layer, Context } from "effect"
import type { CapabilitySet } from "./Capability"
import {
  composeGuestModule,
  GUEST_TEMPLATE_DEFAULT,
  type GuestTemplateId,
} from "./guest/templates"
import { guestBodySyntaxError } from "./guest/validate"

// --- Errors ---

export class IsolateError extends Data.TaggedError("IsolateError")<{
  readonly reason: "timeout" | "sandbox_violation" | "runtime" | "capability_denied"
  readonly message: string
}> {}

// --- Custom binding factory for capabilities ---

/**
 * Build env-injected bindings for a dynamic worker run.
 *
 * IMPORTANT (post red-team hardening, 2026-06-09): if you are exposing a capa-
 * style capability binding (Stripe, R2, …), you MUST return the ScopedCapability-
 * wrapped binding here — never the raw binding. The factory receives `props` so
 * it can read `props.allowedMethods` and call `scopeCapability(raw, allowedMethods)`
 * before handing the wrapped object back. Putting the raw binding in env lets a
 * guest skip the allow-list entirely. There is no longer a way to escape that
 * via `env.STRIPE_RAW` or similar — the host MUST be the wrap site.
 *
 * `props` here is the same `RunOptions.props` object passed into
 * `Isolate.run(..., { props })`. It is shared by reference with the guest's
 * `env.__PROPS` so any mutation would be visible — treat it as read-only.
 */
export type CustomBindingFactory = (
  caps: CapabilitySet | undefined,
  input: unknown | undefined,
  props: RunProps | undefined,
) => Record<string, unknown> | undefined

// --- Per-run resource limits (Worker Loader's only real enforcement primitive) ---

// Re-export the real Cloudflare types instead of maintaining a parallel shim
// (which previously drifted from @cloudflare/workers-types/experimental and
// was flagged by the red-team review, item #10).
//
// `workerdResourceLimits` is `{ cpuMs?: number; subRequests?: number }` — same
// shape as our old `RunLimits`. We keep the `RunLimits` alias for call-site
// stability throughout lab; downstream callers can switch to `workerdResourceLimits`
// at their leisure.
export type RunLimits = workerdResourceLimits

/** Sane defaults for capa-scoped runs. Override per-call as needed. */
export const DEFAULT_RUN_LIMITS: Required<RunLimits> = {
  cpuMs: 30,
  subRequests: 5,
}

/** Props passed to the dynamic Worker via getEntrypoint(name, { props }). */
export interface RunProps {
  /** Per-method allow-list, dotted path (e.g. "charges.create"). */
  allowedMethods?: readonly string[]
  /** Free-form extras for the guest; carried through unchanged. */
  [k: string]: unknown
}

// --- Raw binding type (sourced from @cloudflare/workers-types/experimental) ---
//
// The previous local shim diverged from the real types (red-team item #10):
//   - `name: string` vs the real `name: string | null`
//   - missing `workerdResourceLimits` aliasing
//   - missing optional `compatibilityFlags`, `tails`, etc.
//
// We re-export the real interface as `WorkerLoaderBinding` so existing imports
// across the lab continue to work without each call site changing its import
// shape. We deliberately use a `type` alias (not `interface extends`) so any
// future addition in workers-types is picked up automatically.
export type WorkerLoaderBinding = WorkerLoader

// --- Isolate Service ---

/** Optional per-run knobs threaded through Isolate.run. */
export interface RunOptions {
  /** Props bag, surfaced to the guest as env.__PROPS. */
  props?: RunProps
  /** Override resource limits for this call. Merged over DEFAULT_RUN_LIMITS. */
  limits?: RunLimits
}

export class Isolate extends Context.Service<
  Isolate,
  {
    readonly run: (
      body: string,
      capabilities?: CapabilitySet,
      input?: unknown,
      templateId?: GuestTemplateId,
      options?: RunOptions
    ) => Effect.Effect<unknown, IsolateError>
    readonly spawn: (
      body: string,
      capabilities?: CapabilitySet,
      depth?: number,
      templateId?: GuestTemplateId,
      options?: RunOptions
    ) => Effect.Effect<unknown, IsolateError>
  }
>()("@lab/Isolate") {}

function isolateUsesSelfOutbound(caps?: CapabilitySet): boolean {
  if (!caps) return false
  if (caps.spawn && caps.spawn.depth > 0) return true
  if (caps.workersAi) return true
  if (caps.r2Read) return true
  if (caps.d1Read) return true
  if (caps.durableObjectFetch) return true
  if (caps.containerHttp) return true
  if (caps.petri) return true
  return false
}

// --- Named effectful helpers (Effect.fn for call-site tracing) ---

const hash = Effect.fn("hash")(function* (s: string) {
  const buf = yield* Effect.promise((_signal) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
  )
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12)
})

const snapshotKv = Effect.fn("snapshotKv")(function* (kv: KVNamespace) {
  const list = yield* Effect.promise((_signal) => kv.list())
  const keys = list.keys.map((k) => k.name)
  const entries = yield* Effect.promise((_signal) =>
    Promise.all(keys.map(async (key) => [key, await kv.get(key)] as const))
  )
  return {
    snapshot: Object.fromEntries(entries) as Record<string, string | null>,
    keys,
  }
})

const parseIsolateResponse = Effect.fn("parseIsolateResponse")(function* (res: Response) {
  const body = yield* Effect.tryPromise({
    try: () => res.json() as Promise<Record<string, unknown>>,
    catch: () => new IsolateError({ reason: "runtime", message: "bad json" }),
  })

  if (body["ok"] === false) {
    const errMsg = typeof body["error"] === "string" ? body["error"] : "unknown"
    if (errMsg.includes("not permitted")) {
      return yield* new IsolateError({ reason: "sandbox_violation", message: errMsg })
    }
    if (errMsg.includes("capability not granted")) {
      return yield* new IsolateError({ reason: "capability_denied", message: errMsg })
    }
    return yield* new IsolateError({ reason: "runtime", message: errMsg })
  }

  return body["result"]
})

// --- Execute an isolate with full config ---

const execIsolate = (loader: WorkerLoaderBinding, kvNamespace: KVNamespace | undefined, selfFetcher?: Fetcher, customBindings?: CustomBindingFactory) =>
  Effect.fn("execIsolate")(function* (
    body: string,
    caps: CapabilitySet | undefined,
    input: unknown | undefined,
    templateId: GuestTemplateId = GUEST_TEMPLATE_DEFAULT,
    options: RunOptions = {}
  ) {
    const hasKv = !!(caps?.kvRead && kvNamespace)
    const hasSpawn = !!(caps?.spawn && caps.spawn.depth > 0)
    const spawnDepth = hasSpawn ? caps!.spawn!.depth : 0
    const capKey = [
      hasKv ? ":kv" : "",
      hasSpawn ? `:spawn:${spawnDepth}` : "",
      caps?.workersAi ? ":ai" : "",
      caps?.r2Read ? ":r2" : "",
      caps?.d1Read ? ":d1" : "",
      caps?.durableObjectFetch ? ":do" : "",
      caps?.containerHttp ? ":ctr" : "",
      caps?.petri ? ":petri" : "",
    ].join("")
    const inputKey = input !== undefined ? `:in:${JSON.stringify(input)}` : ""
    const id = yield* hash(templateId + ":" + body + capKey + inputKey)

    const { snapshot, keys } = hasKv
      ? yield* snapshotKv(kvNamespace!)
      : { snapshot: {} as Record<string, string | null>, keys: [] as string[] }

    const syntaxErr = guestBodySyntaxError(body)
    if (syntaxErr) {
      return yield* new IsolateError({
        reason: "runtime",
        message: `guest body syntax: ${syntaxErr}`,
      })
    }

    const wrapped = composeGuestModule(templateId, body, caps, snapshot, keys, input)

    const useOutbound = isolateUsesSelfOutbound(caps)
    const globalOutbound = useOutbound && selfFetcher ? selfFetcher : null

    // Custom env bindings — the host's last chance to wrap a raw capability
    // binding (e.g. STRIPE) in ScopedCapability before the guest sees it. We
    // pass `props` through so the factory can read `props.allowedMethods` and
    // do the wrap server-side. This is the ONLY supported way to expose a
    // capa-style capability to the guest now; raw bindings in env are a
    // documented anti-pattern (see CustomBindingFactory jsdoc + RED-TEAM-FINDINGS.md).
    const props = options.props
    const baseCustomEnv = customBindings ? customBindings(caps, input, props) : undefined

    // Merge per-run props into env as __PROPS so the guest can read its scope
    // (e.g. env.__PROPS.allowedMethods) directly. The WorkerLoader props option
    // is preferred semantically (`getEntrypoint(name, { props })`), but the
    // guest module here is a `fetch` handler — props from getEntrypoint only
    // reach RPC stubs, not the fetch entrypoint's env. Threading via env is
    // the pragmatic equivalent and is what the existing template can read.
    // We *also* pass props to getEntrypoint so an upgrade to an RPC-style
    // guest entrypoint (future work) gets them for free.
    const customEnv: Record<string, unknown> | undefined =
      props || baseCustomEnv
        ? { ...baseCustomEnv, __PROPS: props ?? {} }
        : undefined

    // Limits: defaults merged with per-call overrides. Worker Loader supports
    // cpuMs + subRequests; that's all that's enforceable today.
    const limits: RunLimits = {
      cpuMs: options.limits?.cpuMs ?? DEFAULT_RUN_LIMITS.cpuMs,
      subRequests: options.limits?.subRequests ?? DEFAULT_RUN_LIMITS.subRequests,
    }

    const worker = loader.get(id, async () => ({
      compatibilityDate: "2025-06-01",
      mainModule: "main.js",
      modules: { "main.js": wrapped },
      env: customEnv,
      globalOutbound,
      limits,
    }))

    const res = yield* Effect.tryPromise({
      try: () => worker.getEntrypoint(undefined, { props, limits }).fetch("http://x/"),
      catch: (e) =>
        new IsolateError({ reason: "runtime", message: e instanceof Error ? e.message : String(e) }),
    })

    return yield* parseIsolateResponse(res)
  })

// --- Live Layer ---

export const makeIsolateLive = (
  loader: WorkerLoaderBinding,
  kvNamespace?: KVNamespace,
  selfFetcher?: Fetcher,
  customBindings?: CustomBindingFactory
) => {
  const exec = execIsolate(loader, kvNamespace, selfFetcher, customBindings)
  return Layer.succeed(Isolate)({
    run: Effect.fn("Isolate.run")(function* (
      body: string,
      caps?: CapabilitySet,
      input?: unknown,
      templateId?: GuestTemplateId,
      options?: RunOptions
    ) {
      return yield* exec(body, caps, input, templateId ?? GUEST_TEMPLATE_DEFAULT, options ?? {})
    }),

    spawn: Effect.fn("Isolate.spawn")(function* (
      body: string,
      caps?: CapabilitySet,
      depth?: number,
      templateId?: GuestTemplateId,
      options?: RunOptions
    ) {
      const spawnCaps: CapabilitySet = {
        ...caps,
        spawn: { depth: depth ?? 2 },
      }
      return yield* exec(body, spawnCaps, undefined, templateId ?? GUEST_TEMPLATE_DEFAULT, options ?? {})
    }),
  })
}
