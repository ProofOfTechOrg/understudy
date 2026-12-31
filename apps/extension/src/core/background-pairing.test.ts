import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAIRING_CLAIM_KEY } from "./pairing-client";
import type { PanelMsg, StateMsg, SwMsg } from "../messaging";

const UNDERSTUDY = "https://understudy.proofof.tech";
const SCP = "https://browser.nomixhq.com";
const OFFER = "A".repeat(43);
const DEVICE_ID = "00000000-0000-4000-8000-000000000001";
const CREDENTIAL = `udt_v2_${"B".repeat(43)}`;

const profile = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  publicConfig: vi.fn<() => StateMsg["profileConfig"]>(),
  currentStatus: vi.fn(() => "disabled"),
  blockedReason: vi.fn<() => StateMsg["profileStatusReason"] | null>(),
  stagedServiceOrigin: vi.fn<() => string | null>(),
  pairingCredential: vi.fn<() => Promise<string | undefined>>(),
  configurePaired: vi.fn(async () => {}),
  persistedPairingTransition: vi.fn<() => Promise<"active" | "staged" | null>>(),
  stopAll: vi.fn(async () => {}),
  sessions: { assignments: () => [] },
}));

vi.mock("./profile-client", () => ({
  ProfileClient: class {
    constructor() { return profile; }
  },
}));
vi.mock("./delete-obsolete-database", () => ({
  deleteObsoleteDatabase: async () => {},
}));

type ExternalReply = {
  ok?: boolean;
  status?: string;
  confirmationId?: string;
};
type ExternalListener = (
  message: unknown,
  sender: { url: string },
  sendResponse: (reply: ExternalReply) => void,
) => boolean;

function storageArea(values: Record<string, unknown>) {
  return {
    get: vi.fn(async (key: string) => ({ [key]: values[key] })),
    set: vi.fn(async (next: Record<string, unknown>) => {
      Object.assign(values, next);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key];
    }),
  };
}

function persistedProfile(serviceOrigin: string): NonNullable<StateMsg["profileConfig"]> {
  return { serviceOrigin, deviceId: DEVICE_ID, unattendedEnabled: true, originPolicy: [], policyVersion: 1 };
}

function priorClaim(serviceOrigin: string) {
  return {
    version: 4,
    active: {
      serviceOrigin,
      offer: "C".repeat(43),
      claimId: "D".repeat(43),
      phase: "dispatched",
      previousCredential: null,
    },
    queued: null,
    stopRequested: false,
  };
}

function useNomixBrand(): void {
  vi.stubGlobal("__NOMIX_BRAND__", true);
  vi.stubGlobal("__UNDERSTUDY_SERVICE_ORIGIN__", SCP);
}

async function boot(
  local: Record<string, unknown> = {},
  claimResponse: (url: string, init?: RequestInit) => Promise<Response> = async (url) => Response.json({
    ...persistedProfile(new URL(url).origin),
    deviceCredential: CREDENTIAL,
  }),
) {
  const localArea = storageArea(local);
  const external = vi.fn<(listener: ExternalListener) => void>();
  const panelMessage = vi.fn<(listener: (message: PanelMsg) => void) => void>();
  const panel = {
    name: "panel",
    onMessage: { addListener: panelMessage },
    onDisconnect: { addListener: vi.fn() },
    postMessage: vi.fn<(message: SwMsg) => void>(),
  };
  const connect = vi.fn<(listener: (port: typeof panel) => void) => void>();
  const unusedEvent = { addListener: vi.fn() };
  const setBadgeText = vi.fn<(details: { text: string }) => Promise<void>>(async () => {});
  vi.stubGlobal("browser", {
    storage: { local: localArea, session: storageArea({}) },
    alarms: { onAlarm: unusedEvent, create: vi.fn(async () => {}) },
    debugger: { onEvent: unusedEvent, onDetach: unusedEvent },
    tabs: { onCreated: unusedEvent },
    runtime: { onConnect: { addListener: connect }, onMessageExternal: { addListener: external } },
    sidePanel: { setPanelBehavior: vi.fn(async () => {}) },
    action: { setBadgeText, setBadgeBackgroundColor: vi.fn(async () => {}) },
  });
  const fetchClaim = vi.fn(claimResponse);
  vi.stubGlobal("fetch", fetchClaim);
  vi.stubGlobal("__UNDERSTUDY_STORE__", true);
  vi.stubGlobal("__UNDERSTUDY_ORIGIN_PINNED__", true);
  vi.stubGlobal("defineBackground", (entry: { main: () => void }) => entry);
  const entry = (await import("../entrypoints/background")).default as { main: () => void };
  entry.main();
  connect.mock.calls[0]?.[0](panel);
  const externalListener = external.mock.calls[0]?.[0];
  const sendPanel = panelMessage.mock.calls[0]?.[0];
  if (externalListener === undefined || sendPanel === undefined) {
    throw new Error("pairing listeners were not registered");
  }
  const externalMessage = (origin: string, message: unknown) => new Promise<ExternalReply>((resolve) => {
    externalListener(message, { url: `${origin}/dashboard/pair` }, resolve);
  });
  return {
    fetchClaim,
    local,
    sendPanel,
    offer: (origin: string, expiresAt?: number, offer = OFFER) => externalMessage(origin, {
      type: "understudy_pair_offer",
      offer,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }),
    status: (origin: string, confirmationId: string) => externalMessage(origin, {
      type: "understudy_pair_status",
      confirmationId,
    }),
    badge: () => setBadgeText.mock.calls.at(-1)?.[0].text,
    state: () => panel.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message): message is StateMsg => message.type === "state")
      .at(-1),
  };
}

function pendingId(reply: ExternalReply): string {
  expect(reply.status).toBe("confirmation_pending");
  if (reply.confirmationId === undefined) throw new Error("confirmation ID is missing");
  return reply.confirmationId;
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  profile.publicConfig.mockReturnValue(null);
  profile.blockedReason.mockReturnValue(null);
  profile.stagedServiceOrigin.mockReturnValue(null);
  profile.pairingCredential.mockResolvedValue(undefined);
  profile.persistedPairingTransition.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("external pairing and side-panel consent", () => {
  it("holds a change of service until the panel confirms the displayed offer", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));
    const browser = await boot();
    const expiresAt = Date.now() + 60_000;

    // #when
    const id = pendingId(await browser.offer(UNDERSTUDY, expiresAt));

    // #then
    expect(browser.state()?.pairingConfirmation).toEqual({
      id,
      serviceHost: "understudy.proofof.tech",
      replacesHost: "browser.nomixhq.com",
    });
    expect(browser.local[PAIRING_CLAIM_KEY]).toBeUndefined();
    expect(browser.fetchClaim).not.toHaveBeenCalled();
    expect(await browser.status(SCP, id)).toEqual({ ok: false });
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });
    await vi.waitFor(async () =>
      expect(await browser.status(UNDERSTUDY, id)).toEqual({ ok: true }),
    );
    expect(browser.fetchClaim.mock.calls.map(([url]) => url)).toEqual([
      `${UNDERSTUDY}/v1/pairing/claim`,
    ]);
  });

  it.each(["unpaired", "revoked"] as const)(
    "requires consent for an SCP offer on a %s profile",
    async (kind) => {
      // #given
      if (kind === "revoked") {
        profile.publicConfig.mockReturnValue(persistedProfile(SCP));
        profile.blockedReason.mockReturnValue("credential_revoked");
      }
      const browser = await boot();

      // #when
      pendingId(await browser.offer(SCP, Date.now() + 60_000));

      // #then
      expect(browser.fetchClaim).not.toHaveBeenCalled();
    },
  );

  it.each([
    [null, UNDERSTUDY],
    [UNDERSTUDY, UNDERSTUDY],
    [SCP, SCP],
  ])("redeems a legacy offer from %s's permitted service %s without a prompt", async (origin, offerOrigin) => {
    // #given
    if (origin !== null) profile.publicConfig.mockReturnValue(persistedProfile(origin));
    const browser = await boot();

    // #when
    const reply = await browser.offer(offerOrigin);

    // #then
    expect(reply).toEqual({ ok: true });
    expect(browser.state()?.pairingConfirmation).toBeUndefined();
  });

  it("asks the dashboard for the original expiry before displaying a legacy switch offer", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));
    const browser = await boot();

    // #when
    const reply = await browser.offer(UNDERSTUDY);

    // #then
    expect(reply).toEqual({ status: "expiry_required" });
    expect(browser.state()?.pairingConfirmation).toBeUndefined();
    expect(browser.fetchClaim).not.toHaveBeenCalled();
  });

  it.each(["cancel", "expire"] as const)(
    "drops a held offer on %s and rejects a late confirmation",
    async (action) => {
      // #given
      const browser = await boot();
      const deadline = Date.now() + 1_000;
      const id = pendingId(await browser.offer(SCP, deadline));

      // #when
      if (action === "cancel") browser.sendPanel({ type: "cancelPairing", confirmationId: id });
      else await vi.advanceTimersByTimeAsync(1_000);
      browser.sendPanel({ type: "confirmPairing", confirmationId: id });

      // #then
      expect(await browser.status(SCP, id)).toEqual({ ok: false });
      expect(browser.state()?.pairingConfirmation).toBeUndefined();
      expect(browser.fetchClaim).not.toHaveBeenCalled();
    },
  );

  it("does not let a stale panel click confirm a replacement offer", async () => {
    // #given
    const browser = await boot();
    const deadline = Date.now() + 60_000;
    const staleId = pendingId(await browser.offer(SCP, deadline));
    const replacementId = pendingId(await browser.offer(SCP, deadline, "E".repeat(43)));

    // #when
    browser.sendPanel({ type: "confirmPairing", confirmationId: staleId });

    // #then
    expect(browser.fetchClaim).not.toHaveBeenCalled();
    expect(browser.state()?.pairingConfirmation?.id).toBe(replacementId);
  });

  it("requires a fresh offer if the pairing to replace changed while consent was pending", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(UNDERSTUDY));
    const browser = await boot();
    const id = pendingId(await browser.offer(SCP, Date.now() + 60_000));
    profile.publicConfig.mockReturnValue({
      ...persistedProfile(UNDERSTUDY),
      deviceId: "00000000-0000-4000-8000-000000000002",
    });

    // #when
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });

    // #then
    expect(await browser.status(SCP, id)).toEqual({ ok: false });
    expect(browser.fetchClaim).not.toHaveBeenCalled();
  });

  it("keeps a repeated offer's original hold deadline", async () => {
    // #given
    const browser = await boot();
    const id = pendingId(await browser.offer(SCP, Date.now() + 1_000));

    // #when
    expect(pendingId(await browser.offer(SCP, Date.now() + 60_000))).toBe(id);
    await vi.advanceTimersByTimeAsync(1_000);

    // #then
    expect(await browser.status(SCP, id)).toEqual({ ok: false });
  });

  it("keeps a local Stop All in force until a held offer is confirmed", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(UNDERSTUDY));
    let finishStop!: () => void;
    profile.stopAll.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve; }));
    const browser = await boot();
    browser.sendPanel({ type: "stopAll" });
    await vi.waitFor(() => expect(profile.stopAll).toHaveBeenCalledOnce());

    // #when
    const id = pendingId(await browser.offer(UNDERSTUDY, Date.now() + 60_000));

    // #then
    expect(browser.state()?.profileConfig?.unattendedEnabled).toBe(false);
    expect(browser.fetchClaim).not.toHaveBeenCalled();
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });
    finishStop();
    await vi.waitFor(async () =>
      expect(await browser.status(UNDERSTUDY, id)).toEqual({ ok: true }),
    );
  });

  it.each([SCP, UNDERSTUDY])(
    "keeps a failed claim only when the queued offer is for the same service (%s)",
    async (offerOrigin) => {
      // #given
      profile.publicConfig.mockReturnValue(persistedProfile(offerOrigin));
      const original = priorClaim(UNDERSTUDY);
      const browser = await boot(
        { [PAIRING_CLAIM_KEY]: original },
        async (url) => new URL(url).origin === UNDERSTUDY
          ? new Response(null, { status: 409 })
          : Response.json({ ...persistedProfile(SCP), deviceCredential: CREDENTIAL }),
      );

      // #when
      const reply = await browser.offer(offerOrigin);

      // #then
      if (offerOrigin === SCP) {
        expect(reply).toEqual({ ok: true });
        expect(browser.local[PAIRING_CLAIM_KEY]).toBeUndefined();
      } else {
        expect(reply).toEqual({ ok: false });
        expect(browser.local[PAIRING_CLAIM_KEY]).toMatchObject({
          active: original.active,
          queued: { serviceOrigin: UNDERSTUDY, offer: OFFER },
        });
      }
    },
  );

  it("advances to a different service's queued claim during worker recovery", async () => {
    // #given
    const pending = {
      ...priorClaim(UNDERSTUDY),
      queued: { serviceOrigin: SCP, offer: OFFER, claimId: "E".repeat(43) },
    };
    const browser = await boot(
      { [PAIRING_CLAIM_KEY]: pending },
      async (url) => new URL(url).origin === UNDERSTUDY
        ? new Response(null, { status: 409 })
        : Response.json({ ...persistedProfile(SCP), deviceCredential: CREDENTIAL }),
    );

    // #when
    await vi.waitFor(() => expect(browser.local[PAIRING_CLAIM_KEY]).toBeUndefined());

    // #then
    expect(browser.fetchClaim.mock.calls.map(([url]) => url)).toEqual([
      `${UNDERSTUDY}/v1/pairing/claim`,
      `${SCP}/v1/pairing/claim`,
    ]);
  });

  it("reports a saved pairing while cleanup is pending and preserves the dispatched claim", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(UNDERSTUDY));
    profile.configurePaired.mockRejectedValueOnce(new Error("profile is staged"));
    profile.persistedPairingTransition.mockImplementationOnce(async () => {
      profile.stagedServiceOrigin.mockReturnValue(SCP);
      return "staged";
    });
    const browser = await boot();
    const id = pendingId(await browser.offer(SCP, Date.now() + 60_000));

    // #when
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });

    // #then
    await vi.waitFor(async () =>
      expect(await browser.status(SCP, id)).toEqual({ ok: true, status: "closing_previous_sessions" }),
    );
    expect(browser.state()?.pairing).toEqual({ phase: "success", closingPreviousSessions: true });
    expect(browser.local[PAIRING_CLAIM_KEY]).toMatchObject({
      active: { serviceOrigin: SCP, offer: OFFER, phase: "dispatched" },
    });
  });
});

describe("external pairing under the Nomix brand", () => {
  beforeEach(useNomixBrand);

  it.each(["unpaired", "revoked"] as const)(
    "pairs an %s profile only after the panel confirms",
    async (kind) => {
      // #given
      if (kind === "revoked") {
        profile.publicConfig.mockReturnValue(persistedProfile(SCP));
        profile.blockedReason.mockReturnValue("credential_revoked");
      }
      const browser = await boot();

      // #when
      const id = pendingId(await browser.offer(SCP, Date.now() + 60_000));

      // #then
      expect(browser.fetchClaim).not.toHaveBeenCalled();
      browser.sendPanel({ type: "confirmPairing", confirmationId: id });
      await vi.waitFor(async () =>
        expect(await browser.status(SCP, id)).toEqual({ ok: true }),
      );
      expect(browser.fetchClaim).toHaveBeenCalledOnce();
    },
  );

  it("renews an active Nomix pairing without a question", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));
    profile.pairingCredential.mockResolvedValue(CREDENTIAL);
    const browser = await boot();

    // #when
    const reply = await browser.offer(SCP, Date.now() + 60_000);

    // #then
    expect(reply).toEqual({ ok: true });
    expect(browser.state()?.pairingConfirmation).toBeUndefined();
    expect(JSON.parse(String(browser.fetchClaim.mock.calls[0]?.[1]?.body))).toMatchObject({
      previousCredential: CREDENTIAL,
    });
  });

  it.each([
    ["the block reason and the missing credential", "credential_revoked"],
    ["the missing credential alone", null],
  ] as const)("asks when a revocation before the claim shows in %s", async (_signal, reason) => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));
    profile.pairingCredential.mockImplementation(async () => {
      profile.blockedReason.mockReturnValue(reason);
      return undefined;
    });
    const browser = await boot();

    // #when
    const id = pendingId(await browser.offer(SCP, Date.now() + 60_000));

    // #then
    expect(browser.fetchClaim).not.toHaveBeenCalled();
    expect(browser.local[PAIRING_CLAIM_KEY]).toBeUndefined();
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });
    await vi.waitFor(async () =>
      expect(await browser.status(SCP, id)).toEqual({ ok: true }),
    );
  });

  it("does not take the confirmation of one offer for another", async () => {
    // #given
    const browser = await boot();
    const id = pendingId(await browser.offer(SCP, Date.now() + 60_000));
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });
    await vi.waitFor(async () =>
      expect(await browser.status(SCP, id)).toEqual({ ok: true }),
    );
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));

    // #when
    const reply = await browser.offer(SCP, Date.now() + 60_000, "E".repeat(43));

    // #then
    pendingId(reply);
    expect(browser.fetchClaim).toHaveBeenCalledOnce();
  });

  it("keeps an offer confirmed while an earlier offer is refused", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));
    let resolveCredential!: (credential: string | undefined) => void;
    profile.pairingCredential.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCredential = resolve;
    }));
    const browser = await boot();
    const refused = browser.offer(SCP, Date.now() + 60_000);
    await vi.waitFor(() => expect(profile.pairingCredential).toHaveBeenCalledOnce());
    profile.blockedReason.mockReturnValue("credential_revoked");
    const confirmed = "E".repeat(43);
    const id = pendingId(await browser.offer(SCP, Date.now() + 60_000, confirmed));

    // #when
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });
    resolveCredential(undefined);

    // #then
    await vi.waitFor(async () =>
      expect(await browser.status(SCP, id)).toEqual({ ok: true }),
    );
    pendingId(await refused);
    expect(
      browser.fetchClaim.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).offer),
    ).toEqual([confirmed]);
  });

  it("ends the panel's pairing progress when a refused offer cannot ask", async () => {
    // #given
    profile.publicConfig.mockReturnValue(persistedProfile(SCP));
    const browser = await boot();

    // #when
    const reply = await browser.offer(SCP);

    // #then
    expect(reply).toEqual({ status: "expiry_required" });
    expect(browser.state()?.pairing).toBeUndefined();
  });

  it("drops both offers when a different one arrives during the question", async () => {
    // #given
    const browser = await boot();
    const deadline = Date.now() + 60_000;
    const id = pendingId(await browser.offer(SCP, deadline));

    // #when
    const reply = await browser.offer(SCP, deadline, "E".repeat(43));

    // #then
    expect(reply).toEqual({ ok: false });
    expect(browser.state()?.pairingConfirmation).toBeUndefined();
    expect(browser.state()?.pairing?.phase).toBe("error");
    expect(browser.badge()).toBe("");
    browser.sendPanel({ type: "confirmPairing", confirmationId: id });
    expect(await browser.status(SCP, id)).toEqual({ ok: false });
    expect(browser.fetchClaim).not.toHaveBeenCalled();
    expect(pendingId(await browser.offer(SCP, deadline))).not.toBe(id);
  });

  it("keeps the question when the same offer arrives again", async () => {
    // #given
    const browser = await boot();
    const deadline = Date.now() + 60_000;
    const id = pendingId(await browser.offer(SCP, deadline));

    // #when
    const repeatedId = pendingId(await browser.offer(SCP, deadline));

    // #then
    expect(repeatedId).toBe(id);
    expect(browser.state()?.pairingConfirmation?.id).toBe(id);
    expect(browser.state()?.pairing).toBeUndefined();
    expect(browser.badge()).toBe("1");
  });

  it("drops an unconfirmed claim without a credential during worker recovery", async () => {
    // #given
    const claim = priorClaim(SCP);
    const browser = await boot({
      [PAIRING_CLAIM_KEY]: { ...claim, active: { ...claim.active, phase: "preparing" } },
    });

    // #when
    await vi.waitFor(() => expect(browser.local[PAIRING_CLAIM_KEY]).toBeUndefined());

    // #then
    expect(browser.fetchClaim).not.toHaveBeenCalled();
  });

  it("refuses an offer from the Understudy service", async () => {
    // #given
    const browser = await boot();

    // #when
    const reply = await browser.offer(UNDERSTUDY, Date.now() + 60_000);

    // #then
    expect(reply).toEqual({ ok: false });
  });

  it.each(["confirm", "cancel", "expire"] as const)(
    "marks the toolbar icon while a confirmation waits, until %s",
    async (action) => {
      // #given
      const browser = await boot();
      const id = pendingId(await browser.offer(SCP, Date.now() + 1_000));
      expect(browser.badge()).toBe("1");

      // #when
      if (action === "expire") await vi.advanceTimersByTimeAsync(1_000);
      else {
        browser.sendPanel({
          type: action === "confirm" ? "confirmPairing" : "cancelPairing",
          confirmationId: id,
        });
      }

      // #then
      expect(browser.badge()).toBe("");
    },
  );
});
