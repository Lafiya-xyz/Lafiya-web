# Server Action compatibility across deploys (issue #1020)

Responders and CHWs keep tabs open for hours, and the service worker keeps app
shells alive on purpose. After a deploy, an open tab may still run JavaScript
that calls a Server Action ID the new server no longer has, or posts a payload
the new server rejects. This document covers how the app detects that and what
code changes must respect.

## How skew is detected

- `next.config.ts` derives one build ID (`LAFIYA_BUILD_ID`, then
  `VERCEL_GIT_COMMIT_SHA`, then `GITHUB_SHA`) and sets it as Next's
  `deploymentId` and as `NEXT_PUBLIC_LAFIYA_BUILD_ID`.
- Next tags client requests with the deployment ID (`x-deployment-id`).
  `proxy.ts` compares it with the running build for every request that carries
  a `Next-Action` header. A mismatch returns:

  ```json
  HTTP 409  {"error":"version-skew","buildId":"<current build>"}
  ```

  The body carries no stack trace and no user data. `Cache-Control: no-store`
  is set.
- The proxy stamps every response with `x-lafiya-build-id`, HTML included.
- Each skew emits a `version_skew` log event (`lib/logging/logger.ts`) with
  `from_build_id` (the old client) and `to_build_id` (the running server). This
  is the telemetry counter. Count events grouped by the pair.

Skew is only detectable for bundles built after this change. Earlier bundles
never learned their build ID, so they fail as before. That first deploy is the
baseline.

## Client recovery

Form Server Actions are wrapped with `withVersionSkewRecovery`
(`lib/version-skew/recovery.ts`). On a failure, the wrapper:

1. Checks the live build with a `HEAD` on the current page. A different build
   means skew. Any other failure is rethrown unchanged.
2. Saves the submitted values to the existing **encrypted** draft store
   (IndexedDB, AES-GCM). It does not write PHI to `sessionStorage`.
3. Sets a one-shot resubmit marker and reloads. The marker holds the new build
   ID, so it only fires on the build it was written for.
4. The form restores the draft and resubmits once.

A reload marker keyed by build ID stops a reload loop if the new build also
rejects the request.

## Compatibility rules

These apply to anything a Server Action accepts or returns, and to anything a
client bundle sends to one.

1. **Additive only across one deploy window.** Within one deploy, an old client
   may send the new server a payload shaped by the old code. Add optional
   fields and new actions. Do not rename, remove, or retype a field, and do not
   make an optional field required, until every client that might still be open
   is gone.
2. **Keep the previous shape readable.** The new server must accept the
   previous client's payload for one deploy window. Defaults belong on the
   server (for example `toFormDefaults` in `app/(auth)/profile/actions.ts`).
3. **Never remove or rename an exported Server Action in the same deploy that
   stops using it.** Remove it in a later deploy, after the window has passed.
   Its ID is what an old tab calls.
4. **Do not rely on skew recovery for correctness.** It is a safety net, not a
   contract. A new required field or changed meaning needs a migration plan, not
   a reload.
5. **Keep emergency envelopes.** Service worker deploys must never delete the
   encrypted emergency card cache (`lafiya-emergency-envelopes-*`), offline
   packs, or facility shards. Only superseded app-shell caches
   (`lafiya--<version>`) are pruned. Offline emergency cards must stay readable
   through a deploy.

## Related

- `next.config.ts`: `deploymentId`, `NEXT_PUBLIC_LAFIYA_BUILD_ID`.
- `proxy.ts`: skew guard and build-ID stamp.
- `lib/version-skew/`: pure detection (`skew.ts`) and browser recovery
  (`recovery.ts`).
- `public/sw.js`: app-shell prune that keeps the emergency cache.
- `docs/card-caching-strategy.md`: the offline envelope strategy.
