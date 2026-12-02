import { describe, expect, it } from "vitest";
import { pairingManagementUrl } from "../service-origin";
import { externalPairingOffer, externalPairingStatusRequest } from "./external-pairing";

const OFFER = "A".repeat(43);

describe("externalPairingOffer", () => {
  it.each([
    ["https://understudy.proofof.tech", ""],
    ["https://browser.nomixhq.com", ""],
    ["https://browser.nomixhq.com", `#${OFFER}`],
  ])("accepts the exact pairing page at %s with suffix %s", (serviceOrigin, suffix) => {
    expect(
      externalPairingOffer(
        { type: "understudy_pair_offer", offer: OFFER },
        { url: `${serviceOrigin}/dashboard/pair${suffix}` },
      ),
    ).toEqual({ offer: OFFER, serviceOrigin });
  });

  it("accepts only staging when the build supplies the staging origin", () => {
    const staging = "https://staging.understudy.proofof.tech";
    expect(
      externalPairingOffer(
        { type: "understudy_pair_offer", offer: OFFER },
        { url: `${staging}/dashboard/pair` },
        [staging],
      ),
    ).toEqual({ offer: OFFER, serviceOrigin: staging });
    for (const origin of ["https://understudy.proofof.tech", "https://browser.nomixhq.com"]) {
      expect(
        externalPairingOffer(
          { type: "understudy_pair_offer", offer: OFFER },
          { url: `${origin}/dashboard/pair` },
          [staging],
        ),
      ).toBeNull();
    }
  });

  it("passes through the dashboard's absolute offer expiry", () => {
    const serviceOrigin = "https://browser.nomixhq.com";
    const expiresAt = 1_234_567_890_123;
    expect(externalPairingOffer(
      { type: "understudy_pair_offer", offer: OFFER, expiresAt },
      { url: `${serviceOrigin}/dashboard/pair` },
    )).toEqual({ offer: OFFER, serviceOrigin, expiresAt });
  });

  it.each([
    undefined,
    "http://understudy.proofof.tech/dashboard/pair",
    "https://understudy.proofof.tech/dashboard/pair/",
    "https://understudy.proofof.tech/dashboard/pair?offer=secret",
    "https://browser.nomixhq.com/dashboard",
    "https://browser.nomixhq.com/dashboard/pair?#fragment",
    "https://staging.understudy.proofof.tech/dashboard/pair",
    "https://evil.example/dashboard/pair",
  ])("rejects sender URL %s", (url) => {
    expect(
      externalPairingOffer(
        { type: "understudy_pair_offer", offer: OFFER },
        { url },
      ),
    ).toBeNull();
  });

  it.each([
    null,
    [],
    { type: "understudy_pair_offer", offer: "short" },
    { type: "other", offer: OFFER },
    { type: "understudy_pair_offer", offer: OFFER, extra: true },
    { type: "understudy_pair_offer", offer: OFFER, expiresAt: "1234567890123" },
    { type: "understudy_pair_offer", offer: OFFER, expiresAt: Infinity },
    { type: "understudy_pair_offer", offer: OFFER, expiresAt: 1234567890123, extra: true },
  ])("rejects malformed messages", (message) => {
    expect(
      externalPairingOffer(message, {
        url: "https://understudy.proofof.tech/dashboard/pair",
      }),
    ).toBeNull();
  });
});

describe("externalPairingStatusRequest", () => {
  it("accepts a status request only from a permitted pairing page", () => {
    const serviceOrigin = "https://browser.nomixhq.com";
    const message = { type: "understudy_pair_status", confirmationId: OFFER };
    expect(externalPairingStatusRequest(message, { url: `${serviceOrigin}/dashboard/pair` }))
      .toEqual({ serviceOrigin, confirmationId: OFFER });
    expect(externalPairingStatusRequest(message, { url: `${serviceOrigin}/dashboard` }))
      .toBeNull();
  });
});

describe("pairingManagementUrl", () => {
  it.each([
    ["https://understudy.proofof.tech", "https://understudy.proofof.tech/dashboard"],
    ["https://browser.nomixhq.com", "https://browser.nomixhq.com/dashboard/pair"],
  ])("links the paired profile at %s to its service's management page", (origin, url) => {
    expect(pairingManagementUrl(origin)).toBe(url);
  });
});
