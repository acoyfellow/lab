# capa-loader POC

Proof-of-concept for capa-scoped Dynamic Worker execution. The original Bun
mock and its red-team hardening are documented below. A real workerd run on
2026-06-16 falsified two assumptions: JavaScript Proxy values do not cross the
Worker Loader env boundary, and the configured `cpuMs` / `subRequests` limits
were not enforced on the exercised path. See
[`WORKERD-RESULT-2026-06-16.md`](./WORKERD-RESULT-2026-06-16.md).

The current boundary pieces are:

1. **Per-method scope — MANDATORY, host-side.** `worker/ScopedCapability.ts`
   wraps a capa-style RPC binding with an allow-list. The wrap site is the
   host's `CustomBindingFactory` (see `worker/Loader.ts`), which receives
   `RunOptions.props` so it can call `scopeCapability(raw, props.allowedMethods)`
   before injecting the result into the guest's env. **There is no
   `STRIPE_RAW` / unscoped binding in env.** Methods not on the list throw
   `ScopedCapabilityDenied` *before* the underlying call. The proxy also
   denies `new scoped()`, refuses dotted-key segment shadowing
   (`scoped["a.b"]` ≠ `scoped.a.b`), re-wraps returned functions/objects so
   they cannot be invoked outside the allow-list, and returns hard
   `undefined` for `then` / `Symbol.iterator` / `Symbol.asyncIterator` /
   `Symbol.toPrimitive` so awaiting or coercing the proxy is inert.
2. **Props plumbing** — `worker/Loader.ts` accepts `RunOptions.props` and
   threads them into (a) `customBindings(caps, input, props)` so the host
   can scope capabilities, (b) the guest's `env.__PROPS`, and (c)
   `getEntrypoint(name, { props })` so a future RPC-style entrypoint gets
   them for free.
3. **Resource limits** — `worker/Loader.ts` ships `DEFAULT_RUN_LIMITS`
   (`cpuMs: 30`, `subRequests: 5`) and accepts `RunOptions.limits` overrides;
   limits are passed both to `WorkerLoader.get(..., { limits })` (in the
   code bundle) and to `getEntrypoint(name, { limits })` for belt-and-braces.
   The `WorkerLoaderBinding` / `RunLimits` types now alias the real
   `WorkerLoader` / `workerdResourceLimits` from
   `@cloudflare/workers-types/experimental` (no more parallel shim).
4. **Signed receipt — host-internal integrity check.** `worker/Receipt.ts`
   wraps `{ result, evidence }` in an HMAC-SHA256 envelope with `v` (schema
   version) + `keyId` fields. Verification uses `crypto.subtle.verify`
   (platform constant-time), not a hand-rolled XOR. The canonicalizer
   *rejects* anything JSON cannot losslessly represent — `undefined`,
   `NaN`/`Infinity`, `BigInt`, Symbols, functions, custom `toJSON`
   (including `Date`), `Map`/`Set`, class instances. Two different payloads
   can no longer produce identical signed bytes.

## Run the demo

```bash
cd /path/to/lab
RECEIPT_SIGNING_KEY=dev-only-key bun run examples/capa-loader/demo.ts
```

Expected output (abridged):

```
[1/4] allowed call: charges.create
  -> result.id = ch_mock_100
[2/4] denied call: customers.delete
  -> denied: scoped capability not granted: method "customers.delete" not in allow-list
[3/4] env surface (no raw binding leaked)
  -> env keys = [ "STRIPE", "__PROPS" ]
[4/4] signed receipt
  -> alg   = HMAC-SHA256
  -> v     = 1
  -> keyId = demo-hmac-v1
  -> verify(correct key) = true
  -> verify(wrong key)   = false
  -> verify(tampered)    = false
```

## What's real vs stubbed

Real:
- `ScopedCapability` is hardened and useful within one JavaScript realm, but a
  Proxy-wrapped value is **not** a valid Worker Loader env binding.
- The workerd proof uses a trusted generated-module membrane: the raw RPC
  binding stays in `fetch(env)` scope while a separate user function receives
  only exact allowlisted wrappers.
- `Receipt` sign/verify is the production HMAC, with strict canonicalization.
- `Loader.ts` types are the real Cloudflare `WorkerLoader` /
  `workerdResourceLimits` types.

Stubbed for the POC:
- The demo runs **in Bun (`new Function`)**, not inside `workerd`. It uses a
  `MockWorkerLoaderBinding` that captures the props/limits/env passed to
  `getEntrypoint` and asserts they arrived (and that no raw binding is in
  env). This proves the *wiring* without needing `wrangler dev` and the
  experimental `worker_loader` flag.
- The "Stripe" capability is a hand-rolled mock with two methods
  (`charges.create`, `customers.delete`). Swapping in real `capa-stripe`
  needs only:
  1. A `STRIPE` service binding in `wrangler.toml`.
  2. The `STRIPE_API_KEY` secret.
  3. `scopeCapability(env.STRIPE, props.allowedMethods)` inside a host-side
     `customBindings` factory passed to `makeIsolateLive` — same shape as
     `examples/capa-loader/demo.ts:customBindings`.

## What is NOT validated (be honest)

This is a deliberately partial picture. The following claims are NOT proven
by this POC, even with the red-team hardening applied:

1. **Full production isolate boundary.** A real workerd proof now exists and
   confirms direct egress denial plus the generated-module authority membrane.
   It is a local preview result, not a deployed production SLO.
2. **`cpuMs` and `subRequests` are not enforced on the observed path.** The
   real workerd run passed both limits but an infinite loop wedged the worker
   and eight self-fetches exceeded a configured limit of five. Treat these
   knobs as ineffective until the Worker Loader/preview path is corrected and
   regression-tested.
3. **External-attestability of receipts.** The HMAC is symmetric: anyone
   with `RECEIPT_SIGNING_KEY` can sign or verify. The receipt detects
   tampering by code that does NOT hold the key (e.g. a guest worker,
   downstream consumer, storage layer). It is NOT a third-party attestation
   that the host (vs. some other key-holder) produced the receipt. The
   envelope's `v` + `keyId` fields are deliberately in place so we can add
   an asymmetric `alg` (Ed25519) without a breaking change.
4. **capa-stripe (or any real capa capability) integration.** The real workerd
   proof used Lab's own RPC self binding; Capa remains mock-only.
5. **No coverage of side channels** (timing on the scoped allow-list lookup,
   error-message differences between "denied" and "not a function",
   prototype pollution against the underlying capability, etc.).

### TODO: workerd smoke test

What a `wrangler dev` + `worker_loader` smoke test must prove before any
production wiring is considered safe:

- A guest body that attempts `globalThis.fetch("https://attacker.example/")`
  with `globalOutbound: null` is blocked by workerd, not just by the
  scope wrap.
- A guest body that calls `Array(10_000_000).fill(0)` (or any
  unbounded-loop equivalent) is terminated by `cpuMs` at or under the
  configured limit, not just slowed down.
- A guest body that issues `subRequests + 1` outbound `fetch()` calls (via
  a non-null `globalOutbound`) has the `(N+1)`th call rejected by workerd.
- A guest body that grabs `env.STRIPE` and tries to call a non-allow-listed
  method receives `ScopedCapabilityDenied` (i.e. the host-side wrap
  survives the JSON-RPC marshalling boundary between guest and the
  CustomBindingFactory return value). This is the one most worth proving:
  if `env.STRIPE` arrives at the guest as something other than the
  ScopedCapability proxy (e.g. the binding is unwrapped during transport),
  the entire allow-list collapses.
- A guest body that imports `cloudflare:workers` and tries to instantiate
  a fresh capability binding from inside the isolate fails — i.e. the only
  surface is what we hand it via `customBindings`.

Until that wrangler-dev probe exists, treat "scope enforced" as proven only
for the in-process mock path; the workerd path is *plausibly* enforced via
the same ScopedCapability code but is not regression-protected.

## What a human must review

- The Loader.ts change to `CustomBindingFactory` signature is **backwards-
  incompatible** for any external caller that builds a factory by hand.
  `(caps, input)` is now `(caps, input, props)`. Search for
  `CustomBindingFactory` and `customBindings(` in lab — currently only
  `examples/capa-loader/demo.ts` uses it.
- `DEFAULT_RUN_LIMITS` is conservative (cpuMs:30, subRequests:5). Existing
  lab features that legitimately need more — petri mutations, AI calls,
  spawn — will need explicit overrides via `RunOptions.limits`.
- HMAC signatures are not external attestations. See the `Receipt.ts`
  banner. Inter-org verification requires an asymmetric scheme; the
  envelope is shaped to accept one without breaking changes.
- The canonicalizer is strict by design. Callers handing in `Date` /
  `BigInt` / class instances will get a `ReceiptCanonicalizationError` and
  must pre-serialize. This is the right default; see the
  `Receipt.ts` banner for why.
