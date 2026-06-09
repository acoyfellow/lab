# Red-team findings — capa-loader-poc (2026-06-09)

Reviewers: Kenton Varda (capability boundary), James M Snell (canonicalization/HMAC),
Dane Knecht (operational truth). Read-only; live probes reproduced the issues.

VERDICT: scaffolding works, guarantees do not. Do NOT deploy. The 4 gaps are
closed at the API surface, not at the threat model.

## Tier 1 — blockers (headline claims false as shipped)
1. Scope wrap is OPTIONAL + raw binding sits in env (demo.ts:173 STRIPE_RAW).
   Guest can skip the allow-list. → "per-method scope" is false.
   FIX: wrap in customBindings (mandatory); thread options.props into
   CustomBindingFactory (Loader.ts:19); never put raw capability in env.
2. Proxy escapes via return-value-is-callable (ScopedCapability.ts:91).
   FIX: re-wrap or refuse returned functions/objects.
3. canonicalJSON not canonical (Receipt.ts:44-56): drops undefined, NaN/Infinity
   -> null, Date -> {}, BigInt throws. Collisions -> same signed bytes.
   → "tamper-evident" is false. FIX: RFC 8785 JCS, or reject non-canonical.
4. `new scoped()` not denied (ScopedCapability.ts:60). FIX: construct trap throws.
5. Demo runs in Bun new Function, not workerd. limits + boundary UNVERIFIED.
   FIX: wrangler dev smoke test with worker_loader enabled.

## Tier 2 — serious
6. Dotted-segment allow-list ambiguity (ScopedCapability.ts:64,74) — bypass.
7. then/Symbol.* reachability through get trap — return hard undefined.
8. Homemade XOR constantTimeEqual (Receipt.ts:109-115) — use crypto.subtle.verify.
9. HMAC != external attestation. Label "host-internal integrity check" OR
   implement Ed25519. Add keyId + schema version to envelope now.
10. Local WorkerLoaderBinding shim diverges from @cloudflare/workers-types
    (index.d.ts:4311-4356). Use real types.

## Tier 3
11. Missing tests: construct trap, dotted-key collision, return-value leak,
    Date-in-payload, undefined-key collision.
12. De-dup inline scope() helper in demo.ts.
13. README overconfident — add "What is NOT validated" section.

## Actually solid
- RunOptions {props,limits} plumbing through Isolate.run — clean, backwards-compat.
- signReceipt HMAC-SHA256 happy path correct; sortKeys recursion correct.
- capability_denied reason routing useful.
