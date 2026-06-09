# capa-loader POC

End-to-end proof-of-concept showing the four gaps closed for capa-scoped
Dynamic Worker execution:

1. **Per-method scope** — `worker/ScopedCapability.ts` wraps a capa-style RPC
   binding with an allow-list. Methods not on the list throw
   `ScopedCapabilityDenied` *before* the underlying call.
2. **Props plumbing** — `worker/Loader.ts` now accepts `RunOptions.props` and
   threads them both into the guest's `env.__PROPS` and into
   `getEntrypoint(name, { props })` so a future RPC-style entrypoint gets them
   for free.
3. **Resource limits** — `worker/Loader.ts` ships `DEFAULT_RUN_LIMITS`
   (`cpuMs: 30`, `subRequests: 5`) and accepts `RunOptions.limits` overrides;
   limits are passed both to `WorkerLoader.get(..., { limits })` (in the code
   bundle) and to `getEntrypoint(name, { limits })` for belt-and-braces.
4. **Signed receipt** — `worker/Receipt.ts` wraps the `{ result, evidence }`
   pair in an HMAC-SHA256 envelope keyed off `RECEIPT_SIGNING_KEY`.

## Run the demo

```bash
cd /path/to/lab
RECEIPT_SIGNING_KEY=dev-only-key bun run examples/capa-loader/demo.ts
```

Expected output (abridged):

```
[1/3] allowed call: charges.create
  -> result.id = ch_mock_1
[2/3] denied call: customers.delete
  -> denied: scoped capability not granted: method "customers.delete" not in allow-list
[3/3] signed receipt
  -> alg = HMAC-SHA256
  -> verify(correct key) = true
  -> verify(wrong key)   = false
  -> verify(tampered)    = false

OK
```

## What's real vs stubbed

Real:
- `ScopedCapability` is the production wrapper. Same code path used end-to-end.
- `Receipt` sign/verify is the production HMAC.
- `Loader.ts` signature changes (`RunOptions`, `RunLimits`, `RunProps`) compile
  and pass through to `getEntrypoint(undefined, { props, limits })`.

Stubbed for the POC:
- The demo runs **in Node/Bun**, not inside `workerd`. It uses a
  `MockWorkerLoaderBinding` that emulates the Workers `WorkerLoader.get`
  contract: it captures the props/limits passed to `getEntrypoint` and asserts
  they arrived. This proves the wiring without needing `wrangler dev` and the
  experimental `worker_loader` flag.
- The "Stripe" capability is a hand-rolled mock with two methods
  (`charges.create`, `customers.delete`). Swapping in real `capa-stripe`
  needs only:
  1. A `STRIPE` service binding in `wrangler.toml`.
  2. The `STRIPE_API_KEY` secret.
  3. `scopeCapability(env.STRIPE, props.allowedMethods)` inside the guest body
     (or, better, inside a host-side `customBindings` factory that wraps the
     binding once per run — see `Loader.ts:CustomBindingFactory`).

## What a human must review

- The Loader.ts changes are backwards-compatible (new params default to
  `undefined`), but every existing call site still resolves. Worth eyeballing
  `worker/index.ts` use of `Isolate.run` for any breakage.
- `props` is also forwarded to `getEntrypoint(name, { props })`. The current
  guest is a `fetch` handler so it can't read RPC props directly — we route
  them via `env.__PROPS`. If you ever move the guest to a real RPC
  WorkerEntrypoint, props will already flow.
- `DEFAULT_RUN_LIMITS` is conservative (cpuMs:30, subRequests:5). Existing
  lab features that legitimately need more — petri mutations, AI calls,
  spawn — will need explicit overrides via `RunOptions.limits`.
- The signed receipt uses HMAC, which means the signing key must stay secret
  on the host. For inter-org verification you'll want to swap to Ed25519.
  The envelope shape (`alg`, `sig`, `runId`, `scope`, `payload`, `issuedAt`)
  doesn't need to change.
