# @understudy/connector

## 0.6.0

### Minor Changes

- c5ddaf3: Add the `page-request-v1` capability for declarative same-origin JSON requests
  in unattended sessions. GET uses the read path. An explicitly permitted write
  uses prepare and grant. Durable command and connector records retain the HTTP
  status and omit the response body.

  Report `payment_refused` for blocked payment input and `security_check` when the
  browser encounters a CAPTCHA or verification-code prompt.

- 72b482d: Release protocol 3, remove the cloud-secret command and credential connector,
  and add the `semantic-elements-v1` capability.

  Add bounded semantic capture, deterministic find, inspect, continuation,
  same-document deltas, fixed action failures, device-policy, physical-window
  inventory, suspended-session adoption, and attended-idle.

### Patch Changes

- Updated dependencies [c5ddaf3]
- Updated dependencies [72b482d]
  - @understudy/protocol@0.9.0

## 0.5.1

### Patch Changes

- a1b7120: Expose retryable command timeouts as a typed connector error.
- Updated dependencies [b3212ed]
  - @understudy/protocol@0.8.0

## 0.5.0

### Minor Changes

- Send the command-contract-v2 header and classify `202` as a typed pending outcome.
- Export typed not-started and unknown-outcome errors plus a durable command-status polling helper.
- Hash business idempotency keys into bounded command IDs.
- Require strict bounded connector inputs and consume `@understudy/protocol@0.7.0`.

### Patch Changes

- Updated dependencies:
  - `@understudy/protocol@0.7.0`

## 0.4.0

### Minor Changes

- ebfa8a6: Bind every snapshot and accessibility ref to the exact browser target that
  produced it.

  - `@understudy/protocol`: `snapshot_result` and `screenshot_result` now require
    the attached CDP `tabId` and main-frame `url`. Accessibility refs remain
    opaque, but are now namespaced to the extension session, CDP attachment, and
    snapshot generation so a ref cannot resolve against a replacement browser
    connection or tab.
  - `@understudy/connector`: snapshot reads expose `target: { tabId, url }`.
    Driver failures, including expected-tab mismatches and pages that change
    during capture, return structured `{ ok: false, error }` output with the
    original reason.

  This is a breaking wire change. Upgrade and deploy the protocol, service,
  extension, and connector together. Protocol 0.6 rejects snapshot events from
  older extensions because they lack the required target fields, and connector
  0.4 requires protocol 0.6.

### Patch Changes

- Updated dependencies [ebfa8a6]
  - @understudy/protocol@0.6.0

## 0.3.0

### Minor Changes

- 432e2cc: Add JavaScript-dialog handling breadth.

  - **protocol**: new `dialog` Event (`{ type, tabId, dialogType: alert | confirm | prompt | beforeunload, message, url, defaultPrompt?, disposition: accept | dismiss }`) plus `DialogTypeSchema` / `DialogDispositionSchema` exports. Emitted unsolicited (like `page_event`) after the extension locally handles a page dialog, so a consumer learns what the page said and how it was answered.
  - **connector**: `browser.observe` gains a `get_dialogs` read returning the session's recent dialogs (`ObserveOutput.dialogs`), read from `GET /v1/sessions/:id`.

  The extension now applies a type-aware local disposition (alert/beforeunload accept, confirm/prompt dismiss) instead of blindly dismissing every dialog — a `beforeunload` dismiss previously cancelled navigations. Dispositions are decided synchronously extension-side because an open dialog blocks the single CDP channel; the consumer is notified, never in the response path.

### Patch Changes

- Updated dependencies [432e2cc]
  - @understudy/protocol@0.5.0

## 0.2.0

### Minor Changes

- a29e4b8: Idempotent write retries and a single write-classification source of truth.

  - `@understudy/protocol` now exports `WRITE_COMMAND_TYPES` (and its
    `WriteCommandType` union) as the one classification downstream layers derive
    from, and reclassifies `scroll` / `switch_tab` as writes — so
    `isWriteCommand` returns `true` for them. They are user-visible side effects:
    a `dryRun` must simulate (not perform) them and an idempotent retry must
    replay (not repeat) them, so a relative-`dy` `scroll` never double-scrolls.
    No schema change.
  - `@understudy/connector`'s `act` / `fillCredential` derive the wire
    `commandId` from the breakwater idempotency key (`ik_<key>`) instead of a
    random UUID, so a retry after a lost or unparseable response replays the
    service's recorded write Event instead of executing the write twice.
    Dry-runs keep random ids. The `act` union is now pinned at compile time to
    the protocol's write class minus `fill_secret` (no divergence to reconcile,
    now that `scroll`/`switch_tab` are protocol writes).

### Patch Changes

- Updated dependencies [a29e4b8]
  - @understudy/protocol@0.4.0
