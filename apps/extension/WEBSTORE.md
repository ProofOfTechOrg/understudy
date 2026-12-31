<!-- Content type: Reference -->

# Submit Understudy 0.2.0 to the Chrome Web Store

The Nomix brand has [its own listing and steps](WEBSTORE.nomix.md).

Build and inspect the store artifact before upload:

```bash
pnpm --filter @understudy/extension build:store
pnpm --filter @understudy/extension zip:store
pnpm --filter @understudy/extension test:e2e
zipinfo -1 apps/extension/.output/understudyextension-0.2.0-chrome-store.zip
curl --fail --silent --show-error https://understudy.proofof.tech/privacy >/dev/null
```

Confirm `manifest.json` is at the archive root. Distribution is unlisted, free,
all regions, category Productivity → Tools.

For a protocol change, submit after SCP's matching protocol fork is live and
the release commit has reached `master`. Follow [the protocol release order](RUNBOOK.md#release-a-protocol-change).
Submit the exact ZIP built from the final clean `dev` release commit. Record
that commit and the raw ZIP SHA-256 outside Git while review is pending.

After Chrome Web Store reports the item as published, return to the exact source commit and record the published artifact:

```bash
pnpm --filter @understudy/extension record:store-release \
  --status published \
  --source-commit source_commit_sha
pnpm --filter @understudy/extension verify:store-release
```

Run the recorder from a clean checkout of the exact submitted commit and replace
`source_commit_sha` with that checkout's full `HEAD`. The recorder rejects a dirty
tree, a different commit, or an abbreviated SHA. Commit the resulting
`store-release.json` separately on `dev` and promote the marker to `master`.
The production deployment gate requires the published marker and the matching
build contents.

## Listing copy

**Title:** Understudy Beta

**Short description:** Pair Chrome with Understudy so an authorized AI client
can operate controlled tabs on exact origins you allow.

**Detailed description:**

```text
UNDERSTUDY IS BETA SOFTWARE.

Understudy pairs a dedicated Chrome profile with the hosted Understudy service or the Smart Compliance Platform gateway. An AI client you authorize can open and operate extension-owned tabs only on exact website origins you allow.

Pair from your service's dashboard. The side panel shows device and policy state, controlled-window inventory, connection recovery, an emergency stop, and a local troubleshooting log.

Understudy does not choose tasks or approve actions. Your connected AI client selects bounded semantic page elements and requests actions. Element references are opaque and checked again before use; the extension does not expose selectors or automatically redirect an action to a changed target. You control pairing, allowed origins, API or OAuth connections, and device revocation.

For browser work the service may handle controlled-tab URLs and titles, bounded semantic website content, screenshots, dialogs, requested input actions, browser metadata, status, errors, and command results. The extension excludes editable values, raw HTML, selectors, scripts, and arbitrary DOM attributes from semantic results.

Use a dedicated Chrome profile. Controlled tabs in one profile share that profile's cookies and browser storage. Chrome's debugger banner is process-wide and cannot be suppressed by an extension.
```

Homepage: `https://understudy.proofof.tech/dashboard`

Support: `https://github.com/ProofOfTechOrg/understudy/issues`

Privacy: `https://understudy.proofof.tech/privacy`

Single purpose:

```text
Pair Chrome with Understudy so an AI client the user authorizes can operate extension-owned tabs only on website origins the user allows.
```

## Permissions

- `debugger`: attach CDP only to extension-owned controlled tabs for requested
  page observation and actions.
- `storage`: retain the device credential and policy state, the physical-window
  and recovery registry.
- `alarms`: provide a Manifest V3 wake-up backstop for connection recovery,
  policy/inventory reconciliation, and exact controlled-window cleanup.
- `sidePanel`: pair, show connection and policy state, and stop hosting.
- `https://understudy.proofof.tech/*` and `https://browser.nomixhq.com/*` allow
  the extension to receive pairing offers, request short-lived connect tickets,
  and exchange control and session frames with the service that paired the profile.

The package requests neither `tabs` nor `activeTab`. Select **No remote code**:
all executable code is bundled; remote commands are validated data, not code.

## Data-use declarations

Declare, conservatively:

- Personally identifiable information
- Authentication information
- Web history
- User activity
- Website content
- Personal communications

Confirm the privacy policy states that Understudy does not sell data, use it
for advertising, or permit routine human review.

## Reviewer flow

Do not provide a shared API token, pairing offer, mailbox password, or
personal login. The reviewer uses temporary data.

```text
1. Install the extension and open its side panel. While unpaired it remains idle.
2. Open the dashboard from the panel and sign in with an email address you control.
3. Add https://example.com to the default origins.
4. Choose Pair this browser. The installed extension receives and redeems the one-time offer directly; no code is copied.
5. Create a browser-bound API token or connect an OAuth-capable MCP client to https://understudy.proofoftech/mcp and select this device at consent.
6. Ask the client to open https://example.com. The panel reports one controlled window.
7. Choose Stop hosting and confirm that the controlled window closes.
8. Revoke the device in the dashboard. Existing API and OAuth access for that device fails immediately.

Chrome's debugger banner is process-wide. Dismissing it can detach a controlled tab and does not identify which tab is controlled.
```

Upload only after the full automated gate and the real-Chrome acceptance flow
in `RUNBOOK.md` pass. Store submission is a manual external mutation.
