<!-- Content type: How-to -->

# Verify the Understudy extension in Chrome

This runbook covers the protocol-3 extension, pairing, policy reconciliation,
and owned-window recovery. Use a dedicated Chrome profile. Dismissing Chrome's
process-wide debugger banner can detach a controlled tab.

## Automated gate

From the repository root, with Node 22 or newer:

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm --filter @understudy/extension test:e2e
pnpm --filter @understudy/extension build:staging
pnpm --filter @understudy/extension verify:staging-build
pnpm --filter @understudy/extension build:store
pnpm --filter @understudy/extension zip:store
```

`test:e2e` validates the store manifest and loads the internal E2E build in local Chrome.
It configures hosting through the side panel and exercises bounded
semantic discovery across large pages, frames, and shadow DOM.

## Release a protocol change

1. Merge the Understudy protocol change to `dev`.
2. Deploy the matching protocol fork to the hosted Smart Compliance Platform
   (SCP) browser gateway.
3. Promote Understudy's release commit from `dev` to `master`.
4. Submit the store ZIP for that commit and record it once Chrome Web Store
   publishes it. Follow [the store submission procedure](WEBSTORE.md).

Expect `master`’s Deploy run to fail at `verify:store-release` until you promote the store record to `published`.

## Verify semantic discovery

1. Confirm `device_hello` advertises `semantic-elements-v1` before enabling the
   new MCP tools for a canary.
2. Capture the default viewport-interactive snapshot. It must return at most 80
   descriptors and 32 KiB, even on the 10,000-element fixture.
3. Find the late offscreen target by exact label. The result must not emit the
   intervening fixture text.
4. Inspect the target and continue the original cursor. Both operations must
   preserve snapshot ID, generation, and refs without a full capture.
5. Find targets inside a same-process iframe, a cross-origin OOPIF, and open
   shadow DOM. An unresolved child frame must produce partial coverage and a
   bounded placeholder.
6. Trigger the fixture's custom click handler, then request `changesOnly`. The
   same loader, URL, and frame topology must produce a structured delta; a
   navigation must return a normal snapshot with `delta.applied: false`.
7. Replace or rename a retained target. The old ref must return a fixed stale or
   target-changed reason and must never dispatch to a replacement.
8. Evict the extension worker. Old cursors must return `cursor_expired`; old
   refs must not revive from the persisted generation.
9. Confirm editable and password values never appear in
   protocol events, WSS, MCP output, logs, journals, storage, or analytics.

## Load the release build

1. Build with `pnpm --filter @understudy/extension build:store`.
2. Open `chrome://extensions`, enable Developer mode, and choose Load unpacked.
3. Select `apps/extension/.output/chrome-mv3-store/`.
4. Confirm the manifest requests the expected debugger, storage, alarms, and
   side-panel permissions. Check that both host permissions and external
   message matches contain exactly `https://understudy.proofof.tech/*` and
   `https://browser.nomixhq.com/*`.

Do not use WXT development mode for release acceptance.

## Load the Nomix build

1. Build with `pnpm --filter @understudy/extension build:nomix`, then run
   `pnpm --filter @understudy/extension verify:nomix-build`.
2. Load `apps/extension/.output/nomix-chrome-mv3-store/` as in the previous section.
3. Open a Nomix pairing link in an unpaired profile. The toolbar icon must show
   `1` and the side panel must ask before the browser pairs. The badge must clear
   on **Confirm pairing**, on **Cancel**, and when the link expires. A different
   link opened while the question waits must remove the question and the badge.
4. Revoke the profile in Nomix and open a new link. The panel must ask again.

## Verify staging pairing

Use the pinned staging build to test hosted changes before store submission:

1. Build with `pnpm --filter @understudy/extension build:staging`.
2. Run `pnpm --filter @understudy/extension verify:staging-build`.
3. Load `apps/extension/.output/chrome-mv3-staging/` through `chrome://extensions`.
4. Confirm Chrome reports extension ID `ebpcldlibljfjhcfknagjcdmhggeknfc`.
5. Sign in at `https://staging.understudy.proofof.tech/dashboard` and pair the browser.
6. Confirm the extension rejects pairing messages from either production host
   and from loopback. On staging, verify that a fragment on the exact pairing
   page is accepted and that a query or trailing slash is refused.
7. Verify hosted control, OAuth, Model Context Protocol (MCP), dashboard, privacy, and side-panel links remain on staging.

The staging extension retains internal controls and broad host permissions. Do not submit it to the Chrome Web Store.

## Pair and reconcile policy

1. Sign in at `https://understudy.proofof.tech/dashboard`.
2. Set the default general origins. An empty default is valid but cannot open a
   session.
3. Select **Pair this browser**. The dashboard must send a one-time offer
   directly to the extension; no offer appears in a URL or copy field.
4. Confirm the side panel reports the device label, online state, policy
   version, and zero owned windows.
5. Add an exact origin. It must remain unavailable until the extension
   acknowledges the new version, then become available without re-pairing.
6. Remove an origin used by a controlled tab. The backend must fence the lease,
   terminalize the session, and push the narrower policy immediately.
7. Replay or alter the pairing offer and try it from an unlisted origin. Each
   must fail. Re-pair with Understudy and verify that the device credential
   rotates and the previous credential stops working.

## Verify SCP pairing

1. In the SCP console, create a pairing offer. Open the link in the Chrome
   profile with the store extension installed.
2. Confirm the gateway page at `https://browser.nomixhq.com/dashboard/pair`
   removes the fragment from the current history entry and pairs the extension.
3. Restart Chrome and verify that the same device reconnects to the SCP gateway.

## Exercise lifecycle convergence

Use two sessions to reach the default capacity and verify profile and origin
collisions independently.

- After a control-socket interruption, the device becomes `recovering` at 75
  seconds and the sessions remain pollable.
- At 90 seconds, sessions become `suspended` and capacity is reclaimed. Their
  profile and origin collisions still apply.
- A same-browser-epoch inventory can recover the exact assignment.
- A new browser epoch adopts by incrementing the lease fence only when current
  capacity, profile, and policy permit it.
- Failed adoption terminalizes the old session as `lost`.
- After 15 minutes suspended, the lease becomes `lost` and exact orphan cleanup
  is sent.

Create a controlled window, terminate the extension worker immediately after
Chrome creates it, then wake the worker. The `storage.session` checkpoint and
content-free `storage.local` recovery mirror must contain the browser epoch,
IDs, and full lease fence before the runtime assignment. Recovery may close
registered unowned windows and server-reported exact orphans, but it must not
close an ordinary restored tab.

Then exit Chrome completely so `storage.session` is cleared, reopen the same
profile, and wake the extension. It must reconstruct the exact assignment and
owned-window registry from the local recovery mirror without closing the owned
window or adopting an ordinary restored tab.

For attended mode, detach deliberately and through Chrome's debugger banner.
The extension must send the current attachment UUID and tab ID. The backend
enters `idle`, clears browser data, tabs, URL, and dialogs, and ignores a stale
detach from an older attachment. Socket loss remains `detached`.

## Network-blip diagnosis

Run `scripts/network-blip-harness.sh` from the repository root. The credential
file and evidence JSONL must be absolute paths outside Git and mode `0600`.
Set the three required environment variables shown below and confirm no
production soak is active. The harness asks for `BREAK` immediately before
changing firewall or Tailscale state and restores state through traps.

Required baseline cases remain:

```bash
UNDERSTUDY_DEVICE_ID='<device-uuid>' \
UNDERSTUDY_TEST_ORIGIN='https://allowed.example' \
UNDERSTUDY_SOAK_CONFIRMED_INACTIVE=yes \
scripts/network-blip-harness.sh a 60 /absolute/credential.json /absolute/test-a-60.jsonl

UNDERSTUDY_DEVICE_ID='<device-uuid>' \
UNDERSTUDY_TEST_ORIGIN='https://allowed.example' \
UNDERSTUDY_SOAK_CONFIRMED_INACTIVE=yes \
scripts/network-blip-harness.sh a 120 /absolute/credential.json /absolute/test-a-120.jsonl

UNDERSTUDY_DEVICE_ID='<device-uuid>' \
UNDERSTUDY_TEST_ORIGIN='https://allowed.example' \
UNDERSTUDY_SOAK_CONFIRMED_INACTIVE=yes \
scripts/network-blip-harness.sh b 30 /absolute/credential.json /absolute/test-b-30.jsonl
```

Do not add a secondary control origin. Use the result table in
`docs/network-blip-rollout-handoff.md` to select any retry change.

## Acceptance record

Record the source SHA, extension version, browser version, device ID, policy
version, session/lease fences, observed timestamps, and fixed outcome enums.
Keep raw credentials and raw outage evidence outside Git.

Release only when automated checks pass, the physical-window negative paths
pass in real Chrome, and all three independent review lanes are clean.
