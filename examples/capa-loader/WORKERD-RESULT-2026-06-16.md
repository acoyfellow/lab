# Real workerd result — 2026-06-16

This result replaces the earlier assumption that a host-created JavaScript
`Proxy` can be injected through a Worker Loader environment binding.

## Environment

- Lab branch: `capa-loader-poc`
- Alchemy: `0.91.2`
- Wrangler: `4.85.0`
- Execution: Lab's actual local workerd worker with a Cloudflare Worker Loader
  remote binding proxy
- Proof route: `POST /proof/capa-loader`, present only when
  `LAB_CAPA_PROOF_KEY` is set

Alchemy's preview exchange initially failed because the workers.dev exchange
endpoint returned Cloudflare error 1010 to its bare fetch. Wrangler treats token
expansion as optional and falls back to the API-provided token; the installed
local Alchemy dependency was temporarily adjusted to match that behavior. No
Alchemy patch was committed to Lab.

## Baseline

```bash
curl -X POST http://127.0.0.1:1337/run \
  -H 'content-type: application/json' \
  -d '{"body":"return 40 + 2","capabilities":[]}'
```

Result:

```json
{"ok":true,"result":42,"resultId":"fc24296209"}
```

This proves the request reached a real Worker Loader guest rather than the Bun
mock used by `examples/capa-loader/demo.ts`.

## Boundary matrix

| Claim | Result | Evidence |
|---|---|---|
| `globalOutbound: null` blocks direct internet fetch | **PASS** | `fetch("https://example.com")` returned workerd's “not permitted to access the internet” error. |
| `cpuMs: 30` terminates runaway guest code | **FAIL** | `while (true) {}` left the request and local worker wedged beyond a 15-second client timeout. |
| `subRequests: 5` limits self-fetch calls | **FAIL** | Eight sequential `fetch("http://internal/health")` calls all returned HTTP 200. |
| Host-created `ScopedCapability` Proxy crosses Worker Loader env | **FAIL** | Guest startup returned `function() {} could not be cloned`; neither host method ran. |
| Trusted generated-module membrane exposes one exact method | **PASS** | `capaProofAllowed({value:42})` returned `{allowed:true,value:42}` and host counter became `1`. |
| Unlisted method cannot dispatch | **PASS** | `tools.capaProofDenied` was `undefined`; invocation failed locally and the host denied counter remained absent. |
| User function cannot access raw env | **PASS** | Both `typeof env` and `typeof globalThis.env` were `undefined` inside the separate module-level user function. |
| Receipt scope equals granted authority | **PASS** | HMAC receipt scope was exactly `["capaProofAllowed"]`; correct key verified and wrong key failed. |

## Architectural consequence

Do not inject a JavaScript Proxy as a Worker Loader env value. It is not
structured-cloneable.

For Worker Loader execution, raw RPC bindings must remain reachable only from
trusted generated module code. The generated module builds exact wrappers for
the reviewed allowlist and passes those wrappers to a separately defined user
function. The user function has no lexical access to `fetch(env)` and receives
no raw binding.

This is not equivalent to a host-side Proxy. The trusted module generator and
body-insertion boundary become security-critical and need their own hostile
syntax/reflection suite before production use.

## Official `@cloudflare/codemode` comparison

The same allowlisted callback was exercised through
`@cloudflare/codemode@0.4.0`'s `DynamicWorkerExecutor` in real workerd.

Result: **PASS**.

- `capaProofAllowed` dispatched once and returned 42.
- `capaProofDenied` returned `Tool "capaProofDenied" not found`.
- The denied host counter remained absent.
- The signed Lab receipt contained exactly `["capaProofAllowed"]`.
- Adapting Alchemy's preview binding required four lines: the preview proxy
  exposed `WorkerLoader.get()` but not `load()`, so `load(code)` delegated to
  `get(uniqueId, async () => code)`.

Integration findings:

1. The package README says its main utilities need no framework peer, but the
   main bundle statically imports `ai`; Lab could not bundle until `ai` (and its
   peer `zod`) were installed.
2. User code executed as an arrow inside `WorkerEntrypoint.evaluate()` observed
   `typeof this.env === "object"`. Any bindings deliberately supplied to
   `DynamicWorkerExecutor` are therefore part of guest authority and must be
   treated as such. The proof supplied no raw capability binding there; tool
   callbacks crossed Workers RPC through the executor's `ToolDispatcher`.
3. The official package already detects sanitized-name collisions, supports
   MCP/OpenAPI connectors, approval-paused actions, replay, rollback, snippets,
   durable execution logs, and output limits. Those contracts overlap the
   Worker-facing role previously considered for `mcp-code-mode`.

## Remaining blockers

1. Determine why `workerdResourceLimits` supplied through this Alchemy/Worker
   Loader path did not enforce `cpuMs` or `subRequests`.
2. Add host-side wall-clock termination around guest execution; configured
   workerd limits cannot currently be the only safety mechanism.
3. Use the official executor/connector path for Worker-facing Code Mode rather
   than growing a second implementation in Lab.
4. Run the same proof with a real Capa service binding, not the Lab self binding.
5. Upstream or consume the Wrangler-compatible preview-token fallback in
   Alchemy so local reproduction does not require an ignored dependency edit.
6. Report/fix the official package's optional-peer bundling mismatch.

## Conclusion

The real isolate and exact allowlisted RPC bridge are viable. The official
Cloudflare Code Mode executor already owns that Worker-facing bridge and is the
preferred substrate for Lab. Resource-budget enforcement is not proven and
currently fails the observed behavior. This is enough to decide ownership, but
not enough to deploy a general MCP Code Mode integration through Lab.
