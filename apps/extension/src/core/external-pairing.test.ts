import { describe, expect, it } from "vitest";
import { externalPairingOffer } from "./external-pairing";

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
  ])("rejects malformed messages", (message) => {
    expect(
      externalPairingOffer(message, {
        url: "https://understudy.proofof.tech/dashboard/pair",
      }),
    ).toBeNull();
  });
});
