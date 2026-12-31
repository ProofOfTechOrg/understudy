import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNomixBundle,
  contentDigest,
  validateRelease,
  validateStoreManifest,
  validateZipEntries,
} from "./store-release.mjs";

const temporary = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true })));
});

describe("store release gate", () => {
  it("uses the canonical sha256sum inventory format", async () => {
    const root = await temporaryDirectory();
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "a.txt"), "alpha");
    await writeFile(join(root, "nested", "b.txt"), "beta");
    expect(await contentDigest(root)).toBe(
      "8db717a4b1da7a7c1e8a2e1ac67a4099f96053b1eb0f400d59725b1eb3f7391f",
    );
  });

  it("requires a published release and full source provenance for production", () => {
    const release = releaseMarker({ status: "in_review", sourceCommit: null });
    expect(() => validateRelease(release)).toThrow(/not published/);
    expect(validateRelease(release, true)).toEqual(release);
    expect(() =>
      validateRelease(releaseMarker({ status: "published", sourceCommit: null })),
    ).toThrow(/source commit/);
  });

  it("rejects staging authority in a store manifest", () => {
    const manifest = storeManifest();
    manifest.homepage_url = "https://staging.understudy.proofof.tech/dashboard";
    expect(() => validateStoreManifest(manifest, "0.2.0")).toThrow(/homepage/);
    manifest.homepage_url = "https://understudy.proofof.tech/dashboard";
    manifest.key = "staging-key";
    expect(() => validateStoreManifest(manifest, "0.2.0")).toThrow(/pinned/);
  });

  it.each(["host_permissions", "externally_connectable"])("requires the exact store allowlist in %s", (field) => {
    for (const matches of [
      ["https://understudy.proofof.tech/*"],
      ["https://browser.nomixhq.com/*"],
      [...storeManifest().host_permissions, "https://staging.understudy.proofof.tech/*"],
      ["<all_urls>"],
    ]) {
      const manifest = storeManifest();
      manifest[field] = field === "host_permissions" ? matches : { matches };
      expect(() => validateStoreManifest(manifest, "0.2.0", true)).toThrow(/network origins/);
    }
  });

  it("preserves opt-in verification of the 0.1.2 pairing manifest", () => {
    const manifest = {
      ...storeManifest(),
      version: "0.1.2",
      host_permissions: ["https://understudy.proofof.tech/*"],
      externally_connectable: undefined,
    };
    expect(() => validateStoreManifest(manifest, "0.1.2", true)).not.toThrow();
    expect(() => validateStoreManifest(manifest, "0.1.2")).toThrow(/network origins/);
  });

  it("rejects unsafe, duplicate, and symlinked store entries", async () => {
    expect(() => validateZipEntries(["../manifest.json"])).toThrow(/unsafe/);
    expect(() => validateZipEntries(["manifest.json", "manifest.json"])).toThrow(
      /duplicate/,
    );
    const root = await temporaryDirectory();
    await writeFile(join(root, "outside"), "secret");
    await symlink(join(root, "outside"), join(root, "linked"));
    await expect(contentDigest(root)).rejects.toThrow(/symlinks/);
  });
});

describe("Nomix store release gate", () => {
  it("accepts the Nomix manifest only under the Nomix brand", () => {
    expect(() => validateStoreManifest(nomixManifest(), "0.2.0", false, "nomix")).not.toThrow();
    expect(() => validateStoreManifest(nomixManifest(), "0.2.0")).toThrow(/identity/);
  });

  it.each([
    ["name", { name: "Understudy Beta" }, /identity/],
    ["key", { key: "pinned" }, /pinned/],
    ["homepage", { homepage_url: "https://understudy.proofof.tech/dashboard" }, /homepage/],
    ["host", { host_permissions: ["<all_urls>"] }, /network origins/],
    [
      "pairing page host",
      { externally_connectable: { matches: storeManifest().host_permissions } },
      /network origins/,
    ],
    ["permission", { permissions: [...nomixManifest().permissions, "tabs"] }, /permissions/],
    ["permission list", { permissions: ["debugger", "storage", "alarms"] }, /permissions/],
    ["manifest key", { optional_host_permissions: ["https://*/*"] }, /keys/],
    [
      "external connection",
      { externally_connectable: { ...nomixManifest().externally_connectable, ids: ["*"] } },
      /external connections/,
    ],
  ])("refuses a Nomix manifest with a wrong %s", (_field, change, message) => {
    expect(() =>
      validateStoreManifest({ ...nomixManifest(), ...change }, "0.2.0", false, "nomix"),
    ).toThrow(message);
  });

  it("refuses the Understudy item's release record", () => {
    expect(() => validateRelease(releaseMarker(), false, "nomix")).toThrow(/identity/);
  });

  it.each([
    ["background.js", 'fetch("https://understudy.proofof.tech/v1")', /service/],
    ["background.js", 'title = "Understudy"', /name/],
    ["sidepanel.html", "<title>understudy</title>", /name/],
  ])("refuses a bundle whose %s holds %s", async (file, content, message) => {
    const root = await temporaryDirectory();
    await writeFile(join(root, file), content);
    await expect(assertNomixBundle(root)).rejects.toThrow(message);
  });

  it.each([
    ["no service", 'connect("/v1")'],
    ["another service", 'fetch("https://example.com/v1")'],
    [
      "a second service",
      'fetch("https://browser.nomixhq.com/v1"); new WebSocket("wss://example.com/v1")',
    ],
  ])("refuses a worker that names %s", async (_case, content) => {
    const root = await temporaryDirectory();
    await writeFile(join(root, "background.js"), content);
    await expect(assertNomixBundle(root)).rejects.toThrow(/origin alone/);
  });

  it("accepts the wire names, library references and the licence notices", async () => {
    const root = await temporaryDirectory();
    await writeFile(
      join(root, "background.js"),
      'type === "understudy_pair_offer"; "https://browser.nomixhq.com"; "https://json-schema.org/draft"',
    );
    await writeFile(join(root, "THIRD_PARTY_NOTICES.txt"), "Understudy adapts portions");
    await expect(assertNomixBundle(root)).resolves.toBeUndefined();
  });
});

async function temporaryDirectory() {
  const root = await mkdtemp(join(tmpdir(), "understudy-store-test-"));
  temporary.push(root);
  return root;
}

function storeManifest() {
  const matches = ["https://understudy.proofof.tech/*", "https://browser.nomixhq.com/*"];
  return {
    name: "Understudy Beta",
    version: "0.2.0",
    homepage_url: "https://understudy.proofof.tech/dashboard",
    host_permissions: [...matches],
    externally_connectable: {
      matches: [...matches],
    },
  };
}

function nomixManifest() {
  return {
    manifest_version: 3,
    name: "Nomix Agent",
    description: "Runs browser checks.",
    icons: { 128: "icon-128.png" },
    minimum_chrome_version: "125",
    permissions: ["debugger", "storage", "alarms", "sidePanel"],
    action: { default_title: "Open Nomix Agent" },
    background: { type: "module", service_worker: "background.js" },
    side_panel: { default_path: "sidepanel.html" },
    version: "0.2.0",
    homepage_url: "https://nomixhq.com",
    host_permissions: ["https://browser.nomixhq.com/*"],
    externally_connectable: { matches: ["https://browser.nomixhq.com/*"] },
  };
}

function releaseMarker(overrides = {}) {
  return {
    schemaVersion: 1,
    extensionId: "lbmbdjjaodgipnleaggclnobbijpadee",
    version: "0.2.0",
    status: "published",
    sourceCommit: "a".repeat(40),
    zipSha256: "a".repeat(64),
    contentSha256: "b".repeat(64),
    ...overrides,
  };
}
