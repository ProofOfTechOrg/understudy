<!-- Content type: Reference -->

# Submit Nomix Agent to the Chrome Web Store

Nomix Agent is the second brand of this extension. Its values are in
[`brands/nomix/brand.json`](brands/nomix/brand.json). `EXTENSION_BRAND=nomix`
selects the brand and builds only in store mode.

Build and inspect the store artifact before upload:

```bash
pnpm --filter @understudy/extension zip:nomix
pnpm --filter @understudy/extension verify:nomix-build
zipinfo -1 apps/extension/.output/nomixagent-0.2.0-chrome-store.zip
curl --fail --silent --show-error https://nomixhq.com/nomix-agent/privacy/ >/dev/null
```

Confirm `manifest.json` is at the archive root. Distribution is unlisted, free,
all regions, category Productivity → Tools.

The version comes from `package.json`, which Understudy Beta uses too. A new
version changes the Understudy store build, so follow
[the Understudy release order](WEBSTORE.md) before a version change reaches `master`.

## Record the item and the release

1. Upload the ZIP as a draft. Copy the item ID from the store into `extensionId`
   in `brand.json` and commit it. The ID is not part of the bundle, so the
   uploaded contents stay the same.
2. Submit the ZIP built from a clean `dev` commit that contains the ID.
3. After the store reports the item as published, return to that commit, build
   the ZIP again, and record it:

   ```bash
   pnpm --filter @understudy/extension record:nomix-release \
     --status published \
     --source-commit source_commit_sha
   pnpm --filter @understudy/extension verify:nomix-release
   ```

The recorder writes `store-release.nomix.json`. Commit that file separately.
The rules for the source commit are those of [the Understudy recorder](WEBSTORE.md).

## Listing copy

**Title:** Nomix Agent

**Short description:** the `description` in `brand.json`.

**Detailed description:**

```text
THIS IS A WHITE LABEL ENTERPRISE EXTENSION FOR NOMIX.

This extension is unlisted. Nomix gives it directly to its business customers, and it is of no use without a Nomix workspace.

Nomix Agent pairs a Chrome profile with Nomix. When a member of your team starts a browser check in Nomix, the extension opens its own tab and operates the pages that the check opens, on the website addresses your organization allows.

The extension connects to one service only: browser.nomixhq.com. The pages it operates are the websites your team's checks open.

How to use it:
1. In Nomix, create a pairing link and open it in the Chrome profile you want to pair.
2. Click the Nomix Agent icon in the toolbar and confirm the pairing in the side panel. Confirm only if you or your Nomix administrator created the link just now.
3. The side panel then shows the connection, the number of tabs in use, and a log. "Stop browser checks" ends all checks in this browser at once.

For a check, the extension can read the address, title, visible content and structure of the tabs it opened, take screenshots of them, and click and type in them. It sends this to Nomix for the check. It leaves out the values typed into form fields when it describes a page.

Use a separate Chrome profile for the checks. The tabs of a check share the cookies and sign-ins of the profile they run in. Chrome shows its debugger banner while a check runs.
```

Homepage: `https://nomixhq.com`

Support: `hello@nomixhq.com`

Privacy: `https://nomixhq.com/nomix-agent/privacy/`

Single purpose:

```text
THIS IS A WHITE LABEL ENTERPRISE EXTENSION FOR NOMIX. Its single purpose is to run the browser checks that a Nomix customer's team starts: it pairs a Chrome profile with Nomix, connects only to browser.nomixhq.com, and operates the pages those checks open.
```

Claim only the store's exception for unlisted enterprise extensions. Do not claim
the exception for extensions limited to one host: host access is limited to
`browser.nomixhq.com`, but `debugger` works on the pages a check opens.

## Permissions

- `debugger`: read and operate the pages of the tabs that the extension opened
  for a check. It attaches to no other tab.
- `storage`: keep the browser's credential, the allowed website addresses, and
  the record of the windows the extension opened, so that it can close them after
  a restart.
- `alarms`: wake the extension to restore its connection and to close windows
  whose check has ended.
- `sidePanel`: show and confirm the pairing, show the connection, and stop checks.
- Host permission `https://browser.nomixhq.com/*`: receive the pairing link's
  offer, exchange it for a credential, and hold the connection that carries the
  checks. The extension sends requests to no other host.

Select **No remote code**: all executable code is in the package. The commands
the service sends are validated data, not code.

## Data-use declarations

Declare, conservatively:

- Personally identifiable information
- Authentication information
- Web history
- User activity
- Website content
- Personal communications

Certify the three data-use statements of the form (no sale, no unrelated use, no
creditworthiness or lending use) only after comparing each with the published
privacy page and with how the customer uses the results of the checks.

## Reviewer notes

```text
Nomix Agent is an unlisted extension for business customers of Nomix. There is no open sign-up, so an unpaired installation stays idle: the side panel shows "Not paired" and offers the page where a customer creates a pairing link. A video of a complete check is available on request from hello@nomixhq.com.
```

## Images

Take screenshots at 1280x800 with synthetic data only:

1. The Nomix page that creates a pairing link, with the side panel open and not
   paired.
2. The confirmation question in the side panel, with the badge on the toolbar icon.
3. A connected side panel beside a test page during a check.

The 440x280 promotional tile is the logo tile on `#0f172a`, without text.

The icons are in `brands/nomix/public/`. `brands/nomix/render-icons.sh` draws them
from `brands/nomix/logo.svg` with ImageMagick: the tile fills the 16, 32 and 48
pixel icons, and the 128 pixel icon holds a 96 pixel tile with 16 pixels of
transparent space on each side.
