import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SERVICE_ORIGIN,
  PAIRING_CLAIM_KEY,
  PairingError,
  PairingClaimCoordinator,
  createPairingClaimId,
  redeemPairingOffer,
} from "./pairing-client";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const OFFER = "a".repeat(43);
const PREVIOUS_CREDENTIAL = `udt_v2_${"b".repeat(43)}`;
const RECOVERED_CREDENTIAL = `udt_v2_${"e".repeat(43)}`;
const CLAIM_ID = "d".repeat(43);
const SCP_ORIGIN = "https://browser.nomixhq.com";
const UNDERSTUDY_OFFER = { offer: OFFER, serviceOrigin: DEFAULT_SERVICE_ORIGIN };
const VALID_BODY = {
  serviceOrigin: "https://understudy.proofof.tech",
  deviceId: "00000000-0000-4000-8000-000000000001",
  deviceCredential: `udt_v2_${"c".repeat(43)}`,
  originPolicy: ["https://example.com"],
  policyVersion: 1,
  unattendedEnabled: true,
};

function stubFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function storageFixture(initial: Record<string, unknown> = {}) {
  const values = { ...initial };
  return {
    values,
    storage: {
      get: vi.fn(async (key: string) => ({ [key]: values[key] })),
      set: vi.fn(async (next: Record<string, unknown>) => {
        Object.assign(values, next);
      }),
      remove: vi.fn(async (key: string) => {
        delete values[key];
      }),
    },
  };
}

describe("redeemPairingOffer", () => {
  it("posts the opaque offer and current credential to the claim endpoint", async () => {
    const fetchMock = stubFetch(200, VALID_BODY);

    const result = await redeemPairingOffer(
      OFFER,
      PREVIOUS_CREDENTIAL,
      DEFAULT_SERVICE_ORIGIN,
      CLAIM_ID,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      `${DEFAULT_SERVICE_ORIGIN}/v1/pairing/claim`,
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        body: JSON.stringify({
          offer: OFFER,
          claimId: CLAIM_ID,
          previousCredential: PREVIOUS_CREDENTIAL,
        }),
      }),
    );
    expect(result).toEqual(VALID_BODY);
  });

  it("redeems an SCP offer at the SCP claim endpoint", async () => {
    const body = { ...VALID_BODY, serviceOrigin: SCP_ORIGIN };
    const fetchMock = stubFetch(200, body);

    await expect(redeemPairingOffer(OFFER, undefined, SCP_ORIGIN, CLAIM_ID))
      .resolves.toEqual(body);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://browser.nomixhq.com/v1/pairing/claim",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ offer: OFFER, claimId: CLAIM_ID }),
      }),
    );
  });

  it("refuses to send an offer to an unlisted service origin", async () => {
    const fetchMock = stubFetch(200, VALID_BODY);

    await expect(redeemPairingOffer(OFFER, PREVIOUS_CREDENTIAL, "https://other.example"))
      .rejects.toThrow(PairingError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed offers and credentials before any network call", async () => {
    const fetchMock = stubFetch(200, VALID_BODY);
    await expect(redeemPairingOffer("short")).rejects.toThrow(PairingError);
    await expect(redeemPairingOffer(OFFER, "udt_v1_short")).rejects.toThrow(PairingError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("generates a 256-bit base64url claim identity", () => {
    expect(createPairingClaimId()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("maps service failure statuses to panel copy", async () => {
    stubFetch(404, { error: "invalid_or_expired_offer" });
    await expect(redeemPairingOffer(OFFER)).rejects.toThrow(/invalid or has expired/);

    stubFetch(429, { error: "rate_limited" });
    await expect(redeemPairingOffer(OFFER)).rejects.toThrow(/Too many attempts/);

    stubFetch(503, {});
    await expect(redeemPairingOffer(OFFER)).rejects.toThrow(/HTTP 503/);
  });

  it("rejects malformed success bodies", async () => {
    stubFetch(200, { serviceOrigin: "https://x", deviceId: 42 });
    await expect(redeemPairingOffer(OFFER)).rejects.toThrow(/unreadable reply/);
  });

  it.each([
    "https://staging.understudy.proofof.tech",
    SCP_ORIGIN,
  ])("rejects a pairing response claiming a different service authority %s", async (serviceOrigin) => {
    stubFetch(200, {
      ...VALID_BODY,
      serviceOrigin,
    });

    await expect(redeemPairingOffer(OFFER)).rejects.toThrow(
      /unexpected service origin/,
    );
  });

  it("wraps network failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("boom")));
    await expect(redeemPairingOffer(OFFER)).rejects.toThrow(/Could not reach/);
  });

  it("bounds a blackholed pairing exchange", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));

    const redemption = redeemPairingOffer(OFFER);
    const rejected = expect(redemption).rejects.toThrow(/Could not reach/);
    await vi.advanceTimersByTimeAsync(15_000);

    await rejected;
  });
});

describe("PairingClaimCoordinator", () => {
  it("removes an invalid durable claim instead of retrying it", async () => {
    const { values, storage } = storageFixture({
      [PAIRING_CLAIM_KEY]: { version: 1 },
    });
    const coordinator = new PairingClaimCoordinator(storage);

    await expect(coordinator.next(null, async () => undefined)).resolves.toBeNull();
    expect(storage.remove).toHaveBeenCalledWith(PAIRING_CLAIM_KEY);
    expect(values[PAIRING_CLAIM_KEY]).toBeUndefined();
  });

  it("removes a durable claim with an unlisted origin before resolving its proof", async () => {
    const { values, storage } = storageFixture({
      [PAIRING_CLAIM_KEY]: {
        version: 4,
        active: {
          ...UNDERSTUDY_OFFER,
          serviceOrigin: "https://other.example",
          claimId: CLAIM_ID,
          phase: "preparing",
          previousCredential: null,
        },
        queued: null,
        stopRequested: false,
      },
    });
    const getCredential = vi.fn(async () => PREVIOUS_CREDENTIAL);

    await expect(new PairingClaimCoordinator(storage).next(null, getCredential))
      .resolves.toBeNull();
    expect(getCredential).not.toHaveBeenCalled();
    expect(values[PAIRING_CLAIM_KEY]).toBeUndefined();
  });

  it("persists an offer before resolving its credential proof", async () => {
    const { values, storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);

    await coordinator.request(UNDERSTUDY_OFFER);

    expect(values[PAIRING_CLAIM_KEY]).toEqual({
      version: 4,
      active: expect.objectContaining({
        ...UNDERSTUDY_OFFER,
        phase: "preparing",
        previousCredential: null,
      }),
      queued: null,
      stopRequested: false,
    });

    await expect(
      coordinator.next(UNDERSTUDY_OFFER, () => Promise.resolve(PREVIOUS_CREDENTIAL)),
    ).resolves.toEqual(
      expect.objectContaining({
        offer: OFFER,
        previousCredential: PREVIOUS_CREDENTIAL,
      }),
    );
    expect(values[PAIRING_CLAIM_KEY]).toEqual(
      expect.objectContaining({
        active: expect.objectContaining({ phase: "ready" }),
      }),
    );
  });

  it("serializes cancellation after an in-flight undispatched claim write", async () => {
    const values: Record<string, unknown> = {};
    let releaseSet!: () => void;
    const setGate = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    const storage = {
      get: vi.fn(async (key: string) => ({ [key]: values[key] })),
      set: vi.fn(async (next: Record<string, unknown>) => {
        await setGate;
        Object.assign(values, next);
      }),
      remove: vi.fn(async (key: string) => {
        delete values[key];
      }),
    };
    const coordinator = new PairingClaimCoordinator(storage);

    const claiming = coordinator.request(UNDERSTUDY_OFFER);
    await vi.waitFor(() => expect(storage.set).toHaveBeenCalledOnce());
    const clearing = coordinator.cancel();
    releaseSet();
    await Promise.all([claiming, clearing]);

    expect(values[PAIRING_CLAIM_KEY]).toBeUndefined();
  });

  it("clears a claim that has not crossed the network boundary", async () => {
    const { values, storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);

    await coordinator.request(UNDERSTUDY_OFFER);
    await coordinator.next(UNDERSTUDY_OFFER, () => Promise.resolve(PREVIOUS_CREDENTIAL));
    await coordinator.cancel();

    expect(values[PAIRING_CLAIM_KEY]).toBeUndefined();
  });

  it("migrates and finishes an unresolved version-2 intent after restart", async () => {
    const { values, storage } = storageFixture({
      [PAIRING_CLAIM_KEY]: {
        version: 2,
        offer: OFFER,
        claimId: CLAIM_ID,
        credentialResolved: false,
        previousCredential: null,
      },
    });
    const restarted = new PairingClaimCoordinator(storage);

    await expect(
      restarted.next(UNDERSTUDY_OFFER, () => Promise.resolve(PREVIOUS_CREDENTIAL)),
    ).resolves.toEqual({
      ...UNDERSTUDY_OFFER,
      claimId: CLAIM_ID,
      previousCredential: PREVIOUS_CREDENTIAL,
    });
    expect(values[PAIRING_CLAIM_KEY]).toEqual(
      expect.objectContaining({
        version: 4,
        active: expect.objectContaining({
          claimId: CLAIM_ID,
          phase: "ready",
          previousCredential: PREVIOUS_CREDENTIAL,
        }),
      }),
    );
  });

  it("recovers a version-3 active and queued offer at the original build origin", async () => {
    const queuedOffer = "f".repeat(43);
    const queuedClaimId = "g".repeat(43);
    const { storage } = storageFixture({
      [PAIRING_CLAIM_KEY]: {
        version: 3,
        active: {
          offer: OFFER,
          claimId: CLAIM_ID,
          phase: "dispatched",
          previousCredential: PREVIOUS_CREDENTIAL,
        },
        queued: { offer: queuedOffer, claimId: queuedClaimId },
        stopRequested: false,
      },
    });
    const restarted = new PairingClaimCoordinator(storage);
    const claim = await restarted.next(null, async () => RECOVERED_CREDENTIAL);
    expect(claim).toEqual({
      ...UNDERSTUDY_OFFER,
      claimId: CLAIM_ID,
      previousCredential: PREVIOUS_CREDENTIAL,
    });
    if (claim === null) throw new Error("claim not recovered");

    await restarted.complete(claim);

    await expect(restarted.next(null, async () => RECOVERED_CREDENTIAL)).resolves.toEqual({
      offer: queuedOffer,
      serviceOrigin: DEFAULT_SERVICE_ORIGIN,
      claimId: queuedClaimId,
      previousCredential: RECOVERED_CREDENTIAL,
    });
  });

  it("preserves a dispatched claim through Stop All and replays its exact proof", async () => {
    const { values, storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);
    await coordinator.request(UNDERSTUDY_OFFER);
    const original = await coordinator.next(UNDERSTUDY_OFFER, () =>
      Promise.resolve(PREVIOUS_CREDENTIAL),
    );
    if (original === null) throw new Error("claim not prepared");
    await expect(coordinator.markDispatched(original)).resolves.toBe(true);

    await coordinator.cancel();

    const restarted = new PairingClaimCoordinator(storage);
    await expect(
      restarted.next(null, () => Promise.resolve(RECOVERED_CREDENTIAL)),
    ).resolves.toEqual(original);
    await expect(restarted.disposition(original)).resolves.toEqual({
      allowHosting: false,
      queued: false,
      stopRequested: true,
    });
    await expect(restarted.complete(original)).resolves.toBe(true);
    expect(values[PAIRING_CLAIM_KEY]).toBeUndefined();
  });

  it("does not let a duplicate dispatched offer undo Stop All", async () => {
    const { storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);
    await coordinator.request(UNDERSTUDY_OFFER);
    const original = await coordinator.next(UNDERSTUDY_OFFER, () =>
      Promise.resolve(PREVIOUS_CREDENTIAL),
    );
    if (original === null) throw new Error("claim not prepared");
    await coordinator.markDispatched(original);
    await coordinator.cancel();

    await coordinator.request(UNDERSTUDY_OFFER);

    await expect(coordinator.disposition(original)).resolves.toEqual({
      allowHosting: false,
      queued: false,
      stopRequested: true,
    });
  });

  it("recovers a dispatched rotation before proving a queued offer", async () => {
    const { values, storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);
    await coordinator.request(UNDERSTUDY_OFFER);
    const original = await coordinator.next(UNDERSTUDY_OFFER, () =>
      Promise.resolve(PREVIOUS_CREDENTIAL),
    );
    if (original === null) throw new Error("claim not prepared");
    await coordinator.markDispatched(original);

    const nextOffer = { ...UNDERSTUDY_OFFER, offer: "f".repeat(43) };
    await coordinator.request(nextOffer);

    await expect(coordinator.disposition(original)).resolves.toEqual({
      allowHosting: false,
      queued: true,
      stopRequested: false,
    });
    expect(values[PAIRING_CLAIM_KEY]).toEqual(
      expect.objectContaining({
        active: expect.objectContaining({
          offer: OFFER,
          claimId: original.claimId,
          phase: "dispatched",
          previousCredential: PREVIOUS_CREDENTIAL,
        }),
        queued: expect.objectContaining(nextOffer),
      }),
    );

    await coordinator.complete(original);
    const promoted = await coordinator.next(nextOffer, () =>
      Promise.resolve(RECOVERED_CREDENTIAL),
    );
    expect(promoted).toEqual(
      expect.objectContaining({
        ...nextOffer,
        previousCredential: RECOVERED_CREDENTIAL,
      }),
    );
  });

  it("preserves the origin and retry identity of separate claims for identical offers", async () => {
    const { storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);
    await coordinator.request(UNDERSTUDY_OFFER);
    const dispatched = await coordinator.next(UNDERSTUDY_OFFER, async () => PREVIOUS_CREDENTIAL);
    if (dispatched === null) throw new Error("claim not prepared");
    await coordinator.markDispatched(dispatched);

    const scpOffer = { offer: OFFER, serviceOrigin: SCP_ORIGIN };
    await coordinator.request(scpOffer);
    const restarted = new PairingClaimCoordinator(storage);
    const getCredential = vi.fn(async (_origin: string) => undefined);
    await expect(restarted.next(scpOffer, getCredential)).resolves.toEqual(dispatched);
    expect(getCredential).not.toHaveBeenCalled();
    await restarted.complete(dispatched);

    const promoted = await restarted.next(scpOffer, getCredential);
    expect(promoted).toEqual({
      ...scpOffer,
      claimId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      previousCredential: undefined,
    });
    expect(getCredential).toHaveBeenCalledWith(SCP_ORIGIN);
    if (promoted === null) throw new Error("queued claim not prepared");
    expect(promoted.claimId).not.toBe(dispatched.claimId);
    await restarted.markDispatched(promoted);

    const recovered = new PairingClaimCoordinator(storage);
    await expect(recovered.next(null, getCredential)).resolves.toEqual(promoted);
    expect(getCredential).toHaveBeenCalledOnce();
  });

  it("does not let an obsolete completion remove a replacement", async () => {
    const { storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);
    await coordinator.request(UNDERSTUDY_OFFER);
    const obsolete = await coordinator.next(UNDERSTUDY_OFFER, () =>
      Promise.resolve(PREVIOUS_CREDENTIAL),
    );
    if (obsolete === null) throw new Error("claim not prepared");
    const replacement = { ...UNDERSTUDY_OFFER, offer: "f".repeat(43) };
    await coordinator.request(replacement);

    await expect(coordinator.complete(obsolete)).resolves.toBe(false);
    await expect(
      coordinator.next(replacement, () => Promise.resolve(RECOVERED_CREDENTIAL)),
    ).resolves.toEqual(
      expect.objectContaining({
        ...replacement,
        previousCredential: RECOVERED_CREDENTIAL,
      }),
    );
  });

  it("does not let a stale scheduler consume the newest queued offer", async () => {
    const { storage } = storageFixture();
    const coordinator = new PairingClaimCoordinator(storage);
    const staleOffer = { ...UNDERSTUDY_OFFER, offer: "f".repeat(43) };
    const latestOffer = { ...UNDERSTUDY_OFFER, offer: "e".repeat(43) };
    await coordinator.request(UNDERSTUDY_OFFER);
    const dispatched = await coordinator.next(UNDERSTUDY_OFFER, () =>
      Promise.resolve(PREVIOUS_CREDENTIAL),
    );
    if (dispatched === null) throw new Error("claim not prepared");
    await coordinator.markDispatched(dispatched);
    await coordinator.request(staleOffer);
    await coordinator.request(latestOffer);

    await expect(
      coordinator.next(staleOffer, () => Promise.resolve(RECOVERED_CREDENTIAL)),
    ).resolves.toEqual(dispatched);
    await coordinator.complete(dispatched);
    await expect(
      coordinator.next(staleOffer, () => Promise.resolve(RECOVERED_CREDENTIAL)),
    ).resolves.toBeNull();
    await expect(
      coordinator.next(latestOffer, () => Promise.resolve(RECOVERED_CREDENTIAL)),
    ).resolves.toEqual(
      expect.objectContaining({
        ...latestOffer,
        previousCredential: RECOVERED_CREDENTIAL,
      }),
    );
  });
});
