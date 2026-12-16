import { describe, it, expect, vi, afterEach } from "vitest";
import { PAGE_REQUEST_BODY_MAX_BYTES, type PageRequestWritePolicy } from "@understudy/protocol";
import type { Protocol } from "devtools-protocol";
import { CdpSession } from "./cdp";
import { normalizePageString } from "./semantic/normalize";
import type { RefRecord } from "./semantic/types";

const TEST_SCOPE = "test";
const testRef = (generation: number, sequence: number): string =>
  `a${TEST_SCOPE}:s${generation}e${sequence}`;
const testRefMap = (
  entries: ReadonlyArray<readonly [string, number]>,
  fingerprint: Partial<RefRecord["fingerprint"]> = {},
): Map<string, RefRecord> =>
  new Map(
    entries.map(([ref, backendNodeId]) => [
      ref,
      {
        backendNodeId,
        frameId: "frame-1",
        generation: Number(ref.match(/:s(\d+)e/)?.[1] ?? 0),
        actions: new Set(["click", "type", "key", "scroll", "inspect"]),
        fingerprint: {
          role: "textbox",
          domMetadataKnown: false,
          hidden: false,
          disabled: false,
          readonly: false,
          editable: true,
          focusable: true,
          scrollable: true,
          ...fingerprint,
        },
        identity: `be:root:frame-1:${backendNodeId}`,
      },
    ]),
  );
function seedTestRefs(
  session: CdpSession,
  entries: ReadonlyArray<readonly [string, number]>,
  fingerprint: Partial<RefRecord["fingerprint"]> = {},
): void {
  session.replaceRefMap(testRefMap(entries, fingerprint));
  session.frameSessions.set("frame-1", {
    targetId: "frame-1",
    frameId: "frame-1",
    targetType: "page",
    ready: true,
  });
}

function liveRefResponse(method: string, params?: { backendNodeId?: number }): unknown {
  const backendNodeId = params?.backendNodeId ?? 42;
  if (method === "Accessibility.getPartialAXTree") {
    return {
      nodes: [
        {
          nodeId: `ax-${backendNodeId}`,
          ignored: false,
          role: { type: "role", value: "textbox" },
          backendDOMNodeId: backendNodeId,
          properties: [
            { name: "editable", value: { type: "token", value: "plaintext" } },
            { name: "focusable", value: { type: "booleanOrUndefined", value: true } },
            { name: "focused", value: { type: "booleanOrUndefined", value: true } },
          ],
        },
      ],
    };
  }
  if (method === "DOM.describeNode") {
    return {
      node: {
        nodeId: backendNodeId,
        backendNodeId,
        nodeType: 1,
        nodeName: "INPUT",
        localName: "input",
        nodeValue: "",
        attributes: ["type", "text"],
        isScrollable: true,
      },
    };
  }
  if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
  if (method === "DOM.resolveNode" || method === "Runtime.evaluate") {
    const object = { objectId: "focused-node" };
    return { object, result: object };
  }
  if (method === "Runtime.callFunctionOn") return { result: { value: { target: "allowed" } } };
  return {};
}

function fixedActionFailure(
  commandId: string,
  generation: number,
  reason: "action_failed" | "navigation_blocked" | "timeout" = "action_failed",
  refsStale = false,
  refreshRecommended = true,
): object {
  return {
    type: "action_result",
    commandId,
    ok: false,
    reason,
    generation,
    refsStale,
    refreshRecommended,
  };
}
const ACTIONABLE_AX_TREE = [
  {
    nodeId: "root",
    ignored: false,
    role: { type: "role", value: "RootWebArea" },
    childIds: ["button"],
  },
  {
    nodeId: "button",
    ignored: false,
    role: { type: "role", value: "button" },
    backendDOMNodeId: 42,
  },
];

// Only the storage surface CdpSession.create touches; resolveRefCheck itself
// must never reach the debugger or storage.
function stubBrowserStorage(): void {
  vi.stubGlobal("browser", {
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
      },
    },
  });
}

function stubActionBrowser(): ReturnType<typeof vi.fn> {
  const sendCommand = vi
    .fn()
    .mockImplementation((_target, method: string, params?: { backendNodeId?: number }) =>
      Promise.resolve(liveRefResponse(method, params)),
    );
  vi.stubGlobal("browser", {
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
      },
    },
    debugger: { sendCommand },
  });
  return sendCommand;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Regression guard for the M3 dry-run bug: the service's ref probe used a
// snapshot, which bumps the generation and re-mints every ref - so the probe
// could never see the consumer's ref AND it invalidated all outstanding refs.
// resolveRefCheck must stay a pure ref-map lookup with no generation bump.
describe("CdpSession.resolveRefCheck", () => {
  it("answers ok:true from the live ref map without bumping the generation", async () => {
    // #given a session whose current generation holds the ref
    stubActionBrowser();
    const session = await CdpSession.create(1, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);
    const generationBefore = session.generation;

    // #when the ref is probed
    const event = await session.resolveRefCheck("c1", testRef(0, 1));

    // #then it resolves ok and the generation is untouched (probing must not
    // invalidate the consumer's outstanding refs)
    expect(event).toEqual({
      type: "action_result",
      commandId: "c1",
      ok: true,
      generation: 0,
      refsStale: false,
      refreshRecommended: false,
    });
    expect(session.generation).toBe(generationBefore);
  });

  it("answers ok:false for a stale-generation ref without bumping the generation", async () => {
    // #given a session that has never seen this ref's generation
    stubBrowserStorage();
    const session = await CdpSession.create(1, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);
    const generationBefore = session.generation;

    // #when a ref from another generation is probed
    const event = await session.resolveRefCheck("c2", testRef(9, 9));

    // #then it reports stale without side effects
    expect(event).toEqual({
      type: "action_result",
      commandId: "c2",
      ok: false,
      reason: "stale_ref",
      generation: 0,
      refsStale: true,
      refreshRecommended: true,
    });
    expect(session.generation).toBe(generationBefore);
  });

  it("answers ok:false for a current-generation ref absent from the map", async () => {
    // #given a session whose current generation does not contain this ref
    stubBrowserStorage();
    const session = await CdpSession.create(1, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    // #when a right-generation but unknown ref is probed
    const event = await session.resolveRefCheck("c3", testRef(0, 9));

    // #then it reports stale
    expect(event).toEqual({
      type: "action_result",
      commandId: "c3",
      ok: false,
      reason: "stale_ref",
      generation: 0,
      refsStale: true,
      refreshRecommended: true,
    });
  });

  it("rides the FIFO queue: a probe behind an in-flight snapshot observes its generation bump", async () => {
    // #given a snapshot occupying the FIFO queue, its AX-tree fetch not yet
    // resolved, and a ref that is valid in the CURRENT (pre-bump) generation
    let releaseTree!: (value: { nodes: unknown[] }) => void;
    const sendCommand = vi.fn().mockImplementation((_target, method: string, params) => {
      if (method === "Accessibility.getFullAXTree") {
        return new Promise((resolve) => {
          releaseTree = resolve;
        });
      }
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: {
            frame: { id: "frame-1", loaderId: "loader-1", url: "https://example.com/" },
          },
        });
      }
      return Promise.resolve(liveRefResponse(method, params));
    });
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      debugger: { sendCommand },
    });
    const session = await CdpSession.create(1, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);
    const snapshotPromise = session.snapshotA11y("c-snap");

    // #when a probe for the pre-bump ref is enqueued behind the snapshot,
    // which then completes (bumping to generation 1 and re-minting refs)
    const probePromise = session.resolveRefCheck("c-probe", testRef(0, 1));
    // The queued snapshot body starts on a microtask; wait until it has
    // actually issued the AX-tree fetch before releasing it.
    await vi.waitFor(() => {
      expect(
        sendCommand.mock.calls.some((call) => call[1] === "Accessibility.getFullAXTree"),
      ).toBe(true);
    });
    releaseTree({ nodes: [] });
    await snapshotPromise;

    // #then the probe answered AFTER the bump - stale, exactly what the next
    // real command would see (an off-queue probe would have answered ok:true
    // from the pre-bump map, lying about the ref's future)
    expect(await probePromise).toEqual({
      type: "action_result",
      commandId: "c-probe",
      ok: false,
      reason: "stale_ref",
      generation: 1,
      refsStale: true,
      refreshRecommended: true,
    });
  });
});

describe("CdpSession keyboard dispatch", () => {
  it.each([
    "Pay now", "Confirm order", "تأكيد الطلب", "الدفع عند الاستلام",
    "Pay AED 250", "Pay USD 20", "Pay ١٠٠", "Pay ۱۰۰", "Confirm & Pay", "Order now",
    "Confirm purchase", "Complete payment", "Submit payment", "Make payment", "الدفع عند التوصيل",
    "تاكيد الطلب", "اطلب الآن", "إرسال الطلب", "تأكيد الدفع", "Pla\u200bce \u202eorder\u202c",
  ])(
    "refuses a click on the order control %s before input dispatch",
    async (name) => {
      // #given
      const sendCommand = stubActionBrowser();
      sendCommand.mockImplementation((_target, method: string, params) => {
        const response = liveRefResponse(method, params);
        if (method === "Accessibility.getPartialAXTree") {
          const tree = response as Protocol.Accessibility.GetPartialAXTreeResponse;
          tree.nodes[0]!.role = { type: "role", value: "button" };
          tree.nodes[0]!.name = { type: "computedString", value: name };
        }
        return Promise.resolve(response);
      });
      const session = await CdpSession.create(7, TEST_SCOPE);
      seedTestRefs(session, [[testRef(0, 1), 42]], {
        role: "button",
        name: normalizePageString(name),
      });

      // #when
      const result = await session.click("order", testRef(0, 1));

      // #then
      expect(result).toMatchObject({ ok: false, reason: "payment_refused" });
      expect(sendCommand.mock.calls.some((call) => String(call[1]).startsWith("Input.")))
        .toBe(false);
    },
  );

  it.each(["generic", "checkbox"])("refuses a captured %s click action labelled Place order", async (role) => {
    // #given
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method === "Accessibility.getPartialAXTree") {
        const { nodes } = response as Protocol.Accessibility.GetPartialAXTreeResponse;
        nodes[0]!.role = { type: "role", value: role };
        nodes[0]!.name = { type: "computedString", value: "Place order" };
      }
      return Promise.resolve(response);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]], { role, name: "Place order" });

    // #when
    const result = await session.click("custom-order", testRef(0, 1));

    // #then
    expect(result).toMatchObject({ ok: false, reason: "payment_refused" });
    expect(sendCommand.mock.calls.some((call) => call[1] === "Input.dispatchMouseEvent")).toBe(false);
  });

  it.each(["4", "Tab", "Backspace", "ArrowLeft"])("refuses %s on a card field before focus", async (keys) => {
    // #given
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method === "DOM.describeNode") {
        const { node } = response as Protocol.DOM.DescribeNodeResponse;
        node.attributes = ["type", "text", "autocomplete", "cc-exp"];
      }
      return Promise.resolve(response);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    // #when
    const result = await session.key("card-key", keys, testRef(0, 1));

    // #then
    expect(result).toMatchObject({ ok: false, reason: "payment_refused" });
    expect(sendCommand.mock.calls.some((call) => call[1] === "DOM.focus" || call[1] === "Input.dispatchKeyEvent")).toBe(false);
  });

  it.each(["Alt+p", "Ctrl+Enter", "Meta+a", "Shift+Space"])("refuses the %s chord before dispatch", async (keys) => {
    // #given
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    session.mainFrameId = "frame-1";

    // #when
    const result = await session.key("chord", keys);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "unsupported" });
    expect(sendCommand.mock.calls.some((call) => call[1] === "Input.dispatchKeyEvent")).toBe(false);
  });

  it("dispatches Shift+Tab on a non-payment target", async () => {
    // #given
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    session.mainFrameId = "frame-1";

    // #when
    const result = await session.key("reverse-focus", "Shift+Tab");

    // #then
    expect(result).toMatchObject({ ok: true });
    expect(sendCommand.mock.calls).toContainEqual([
      { tabId: 7 }, "Input.dispatchKeyEvent", expect.objectContaining({ type: "rawKeyDown", key: "Tab", modifiers: 8 }),
    ]);
  });

  it.each(["Enter", "Space"])("reports a missing focused target for %s", async (keys) => {
    // #given
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation(async (_target, method: string) =>
      method === "Runtime.evaluate" ? { result: { value: null } } : liveRefResponse(method));
    const session = await CdpSession.create(7, TEST_SCOPE);
    session.mainFrameId = "frame-1";

    // #when
    const result = await session.key("no-focus", keys);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "target_changed" });
    expect(sendCommand.mock.calls.some((call) => call[1] === "Input.dispatchKeyEvent")).toBe(false);
  });

  it.each(["cc-number", "billing cc-exp-month", "cc-csc"])(
    "refuses typing into %s before focusing the field",
    async (autocomplete) => {
      // #given
      const sendCommand = stubActionBrowser();
      sendCommand.mockImplementation((_target, method: string, params) => {
        const response = liveRefResponse(method, params);
        if (method === "DOM.describeNode") {
          const { node } = response as Protocol.DOM.DescribeNodeResponse;
          node.attributes = ["type", "text", "autocomplete", autocomplete];
        }
        return Promise.resolve(response);
      });
      const session = await CdpSession.create(7, TEST_SCOPE);
      seedTestRefs(session, [[testRef(0, 1), 42]]);

      // #when
      const result = await session.type("card", testRef(0, 1), "synthetic input");

      // #then
      expect(result).toMatchObject({ ok: false, reason: "payment_refused" });
      expect(sendCommand.mock.calls.some((call) => call[1] === "DOM.focus" || call[1] === "Input.insertText"))
        .toBe(false);
    },
  );

  it.each(["Enter", "NumpadEnter", "Space", " "])(
    "refuses %j on the focused order-placement control without a ref",
    async (keys) => {
      // #given
      const sendCommand = stubActionBrowser();
      sendCommand.mockImplementation((_target, method: string, params) => {
        const response = liveRefResponse(method, params);
        if (method === "Accessibility.getPartialAXTree") {
          const tree = response as Protocol.Accessibility.GetPartialAXTreeResponse;
          tree.nodes[0]!.role = { type: "role", value: "button" };
          tree.nodes[0]!.name = { type: "computedString", value: "Place order" };
        }
        return Promise.resolve(response);
      });
      const session = await CdpSession.create(7, TEST_SCOPE);
      session.mainFrameId = "frame-1";

      // #when
      const result = await session.key("focused-order", keys);

      // #then
      expect(result).toMatchObject({ ok: false, reason: "payment_refused" });
      expect(sendCommand.mock.calls.some((call) => call[1] === "Input.dispatchKeyEvent")).toBe(false);
    },
  );

  it.each(["type", "key"] as const)("refuses %s in a payment-provider iframe before focus", async (action) => {
    // #given
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);
    session.frameSessions.set("frame-1", {
      targetId: "frame-1",
      frameId: "frame-1",
      targetType: "iframe",
      ready: true,
      url: "https://js.stripe.com/embedded/field",
    });

    // #when
    const result = action === "type"
      ? await session.type("provider", testRef(0, 1), "synthetic input")
      : await session.key("provider", "Tab", testRef(0, 1));

    // #then
    expect(result).toMatchObject({ ok: false, reason: "payment_refused" });
    expect(sendCommand.mock.calls.some((call) => call[1] === "DOM.focus" || String(call[1]).startsWith("Input.")))
      .toBe(false);
  });

  it("submits typed text with Enter's carriage-return key event", async () => {
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.type("c-submit", testRef(0, 1), "secret", true)).resolves.toEqual({
      type: "action_result",
      commandId: "c-submit",
      ok: true,
      generation: 0,
      refsStale: false,
      refreshRecommended: true,
    });

    expect(
      sendCommand.mock.calls
        .slice(2)
        .filter((call) => ["DOM.focus", "Input.insertText", "Input.dispatchKeyEvent"].includes(call[1] as string)),
    ).toEqual([
      [{ tabId: 7 }, "DOM.focus", { backendNodeId: 42 }],
      [{ tabId: 7 }, "Input.insertText", { text: "secret" }],
      [
        { tabId: 7 },
        "Input.dispatchKeyEvent",
        {
          type: "keyDown",
          modifiers: 0,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          text: "\r",
          unmodifiedText: "\r",
        },
      ],
      [
        { tabId: 7 },
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          modifiers: 0,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        },
      ],
    ]);
  });

  it("does not dispatch a key event when type submit is false", async () => {
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await session.type("c-no-submit", testRef(0, 1), "plain text", false);

    expect(
      sendCommand.mock.calls
        .slice(2)
        .map((call) => call[1])
        .filter((method) => ["DOM.focus", "Input.insertText", "Input.dispatchKeyEvent"].includes(method as string)),
    ).toEqual(["DOM.focus", "Input.insertText"]);
  });

  it("allows repeated typing when only the editable value changes", async () => {
    let liveRead = 0;
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method !== "Accessibility.getPartialAXTree") {
        return Promise.resolve(response);
      }
      liveRead += 1;
      const tree = structuredClone(response) as {
        nodes: Array<{ value?: { type: string; value: string } }>;
      };
      tree.nodes[0]!.value = { type: "string", value: `private-${liveRead}` };
      return Promise.resolve(tree);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.type("first", testRef(0, 1), "first")).resolves.toMatchObject({
      ok: true,
      refreshRecommended: false,
    });
    await expect(session.type("second", testRef(0, 1), "second")).resolves.toMatchObject({
      ok: true,
      refreshRecommended: false,
    });
    expect(
      sendCommand.mock.calls
        .filter((call) => call[1] === "Input.insertText")
        .map((call) => call[2]),
    ).toEqual([{ text: "first" }, { text: "second" }]);
  });

  it("returns target_changed without dispatch when the live semantic identity changed", async () => {
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]], { name: "Original field" });

    await expect(session.type("changed", testRef(0, 1), "must not type"))
      .resolves.toEqual({
        type: "action_result",
        commandId: "changed",
        ok: false,
        reason: "target_changed",
        generation: 0,
        refsStale: true,
        refreshRecommended: true,
      });
    expect(
      sendCommand.mock.calls.some((call) =>
        ["DOM.focus", "Input.insertText"].includes(call[1] as string),
      ),
    ).toBe(false);
  });

  it("treats a formerly absent AX name as a semantic identity change", async () => {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method !== "Accessibility.getPartialAXTree") {
        return Promise.resolve(response);
      }
      const tree = structuredClone(response) as {
        nodes: Array<{ name?: { type: string; value: string } }>;
      };
      tree.nodes[0]!.name = { type: "computedString", value: "New identity" };
      return Promise.resolve(tree);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.type("new-name", testRef(0, 1), "must not type"))
      .resolves.toMatchObject({ ok: false, reason: "target_changed" });
    expect(
      sendCommand.mock.calls.some((call) => call[1] === "Input.insertText"),
    ).toBe(false);
  });

  it.each([
    { propertyName: "disabled", action: "click" as const },
    { propertyName: "readonly", action: "type" as const },
    { propertyName: "hidden", action: "click" as const },
  ])("rejects a live $propertyName target before $action dispatch", async ({
    propertyName,
    action,
  }) => {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method !== "Accessibility.getPartialAXTree") {
        return Promise.resolve(response);
      }
      const tree = structuredClone(response) as {
        nodes: Array<{ properties: Protocol.Accessibility.AXProperty[] }>;
      };
      tree.nodes[0]!.properties.push({
        name: propertyName,
        value: { type: "booleanOrUndefined", value: true },
      } as Protocol.Accessibility.AXProperty);
      return Promise.resolve(tree);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    const result =
      action === "type"
        ? await session.type("state-change", testRef(0, 1), "blocked")
        : await session.click("state-change", testRef(0, 1));
    expect(result).toMatchObject({ ok: false, reason: "target_changed" });
    expect(
      sendCommand.mock.calls.some((call) =>
        ["DOM.focus", "Input.insertText", "Input.dispatchMouseEvent"].includes(
          call[1] as string,
        ),
      ),
    ).toBe(false);
  });

  it("rejects a ref whose owning frame changed before live validation", async () => {
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);
    session.frameSessions.delete("frame-1");

    await expect(session.type("wrong-frame", testRef(0, 1), "blocked")).resolves
      .toMatchObject({ ok: false, reason: "frame_changed" });
    expect(sendCommand.mock.calls).toHaveLength(0);
  });

  it("revalidates after focus and refuses insertion into a replaced target", async () => {
    let liveRead = 0;
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method !== "Accessibility.getPartialAXTree") {
        return Promise.resolve(response);
      }
      liveRead += 1;
      const tree = structuredClone(response) as {
        nodes: Array<{ name?: { type: string; value: string } }>;
      };
      tree.nodes[0]!.name = {
        type: "computedString",
        value: liveRead === 1 ? "Stable field" : "Replacement field",
      };
      return Promise.resolve(tree);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]], { name: "Stable field" });

    await expect(session.type("focus-replace", testRef(0, 1), "blocked")).resolves
      .toMatchObject({ ok: false, reason: "target_changed" });
    expect(sendCommand.mock.calls.some((call) => call[1] === "Input.insertText")).toBe(false);
  });

  it("rechecks generation after awaited live reads", async () => {
    const sendCommand = stubActionBrowser();
    let session!: CdpSession;
    sendCommand.mockImplementation((_target, method: string, params) => {
      if (method === "DOM.describeNode") void session.bumpGeneration();
      return Promise.resolve(liveRefResponse(method, params));
    });
    session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.type("read-race", testRef(0, 1), "blocked")).resolves
      .toMatchObject({ ok: false, reason: "target_changed", generation: 1 });
    expect(sendCommand.mock.calls.some((call) => call[1] === "Input.insertText")).toBe(false);
  });

  it("fails a referenced key without dispatch when DOM focus fails", async () => {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) =>
      method === "DOM.focus"
        ? Promise.reject(new Error("focus failed"))
        : Promise.resolve(liveRefResponse(method, params)),
    );
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.key("focus-failed", "Enter", testRef(0, 1))).resolves
      .toMatchObject({ ok: false, reason: "action_failed" });
    expect(
      sendCommand.mock.calls.some((call) => call[1] === "Input.dispatchKeyEvent"),
    ).toBe(false);
  });

  it("fails typing without pointer fallback when DOM focus fails", async () => {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) =>
      method === "DOM.focus"
        ? Promise.reject(new Error("focus failed"))
        : Promise.resolve(liveRefResponse(method, params)),
    );
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.type("focus-failed", testRef(0, 1), "blocked")).resolves
      .toMatchObject({ ok: false, reason: "action_failed" });
    expect(
      sendCommand.mock.calls.some((call) =>
        ["Input.dispatchMouseEvent", "Input.insertText"].includes(call[1] as string),
      ),
    ).toBe(false);
  });

  it("invalidates only meaningful AX cache updates and ignores focus-only churn", async () => {
    stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    expect(
      session.hasMeaningfulAccessibilityUpdate({
        nodes: [
          {
            nodeId: "ax-42",
            ignored: false,
            backendDOMNodeId: 42,
            properties: [
              {
                name: "focused",
                value: { type: "booleanOrUndefined", value: true },
              },
            ],
          },
        ],
      }),
    ).toBe(false);
    expect(
      session.hasMeaningfulAccessibilityUpdate({
        nodes: [
          {
            nodeId: "ax-42",
            ignored: false,
            backendDOMNodeId: 42,
            name: { type: "computedString", value: "New identity" },
          },
        ],
      }),
    ).toBe(true);
  });

  it("revalidates AX-derived scroll capability with the same source policy", async () => {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation((_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method === "Accessibility.getPartialAXTree") {
        const tree = structuredClone(response) as {
          nodes: Array<{ properties?: Array<{ name: string; value: unknown }> }>;
        };
        tree.nodes[0]!.properties?.push({
          name: "scrollable",
          value: { type: "booleanOrUndefined", value: true },
        });
        return Promise.resolve(tree);
      }
      if (method === "DOM.describeNode") {
        const described = structuredClone(response) as {
          node: { isScrollable?: boolean };
        };
        described.node.isScrollable = false;
        return Promise.resolve(described);
      }
      if (method === "DOM.getBoxModel") {
        return Promise.resolve({
          model: { content: [0, 0, 20, 0, 20, 20, 0, 20] },
        });
      }
      return Promise.resolve(response);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.scroll("ax-scroll", 200, testRef(0, 1))).resolves
      .toMatchObject({ ok: true });
    expect(sendCommand.mock.calls).toContainEqual([
      { tabId: 7 },
      "Input.dispatchMouseEvent",
      expect.objectContaining({ type: "mouseWheel", deltaY: 200 }),
    ]);
  });

  it("uses the same Enter payload for the explicit key command", async () => {
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await session.key("c-enter", "Enter", testRef(0, 1));

    expect(
      sendCommand.mock.calls
        .slice(3)
        .filter((call) => call[1] === "Input.dispatchKeyEvent"),
    ).toEqual([
      [
        { tabId: 7 },
        "Input.dispatchKeyEvent",
        {
          type: "keyDown",
          modifiers: 0,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          text: "\r",
          unmodifiedText: "\r",
        },
      ],
      [
        { tabId: 7 },
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          modifiers: 0,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        },
      ],
    ]);
  });

  it("uses rawKeyDown for keys without text", async () => {
    const sendCommand = stubActionBrowser();
    const session = await CdpSession.create(7, TEST_SCOPE);

    await session.key("c-escape", "Escape");

    expect(sendCommand.mock.calls[0]).toEqual([
      { tabId: 7 },
      "Input.dispatchKeyEvent",
      {
        type: "rawKeyDown",
        modifiers: 0,
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      },
    ]);
  });
});

describe("CdpSession snapshot target identity", () => {
  function stubSnapshotBrowser(
    sendCommand: ReturnType<typeof vi.fn>,
  ): ReturnType<typeof vi.fn> {
    const storageSet = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: storageSet,
        },
      },
      debugger: { sendCommand },
    });
    return storageSet;
  }

  it("returns the attached tab and bracketed main-frame URL with an accessibility snapshot", async () => {
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: {
            frame: {
              id: "frame-1",
              loaderId: "loader-1",
              url: "https://example.com/about",
              urlFragment: "#details",
            },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") return Promise.resolve({ nodes: [] });
      if (method === "Page.createIsolatedWorld") return Promise.resolve({ executionContextId: 1 });
      if (method === "Runtime.evaluate") return Promise.resolve({ result: { value: "clear" } });
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);

    const event = await session.snapshotA11y("c-snapshot");

    expect(event).toEqual({
      type: "snapshot_result",
      commandId: "c-snapshot",
      tree: [],
      tabId: 7,
      url: "https://example.com/about#details",
    });
    expect(sendCommand.mock.calls.map((call) => call[1])).toEqual([
      "Page.getFrameTree",
      "Accessibility.getFullAXTree",
      "Page.getFrameTree",
      "Page.createIsolatedWorld",
      "Runtime.evaluate",
    ]);
  });

  it("fails closed when the attached page redirects while its tree is captured", async () => {
    let frameReads = 0;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        frameReads += 1;
        return Promise.resolve({
          frameTree: {
            frame: {
              id: "frame-1",
              loaderId: `loader-${frameReads}`,
              url:
                frameReads === 1
                  ? "https://example.com/"
                  : "https://evil.example/redirected",
            },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") return Promise.resolve({ nodes: [] });
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    const event = await session.snapshotA11y("c-redirect");

    expect(event).toEqual(fixedActionFailure("c-redirect", 1));
    expect(session.refCount).toBe(0);
    expect(session.generation).toBe(1);
  });

  it("fails closed when only the main-frame URL fragment changes during capture", async () => {
    let frameReads = 0;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        frameReads += 1;
        return Promise.resolve({
          frameTree: {
            frame: {
              id: "frame-1",
              loaderId: "loader-1",
              url: "https://example.com/",
              urlFragment: frameReads === 1 ? "#before" : "#after",
            },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") return Promise.resolve({ nodes: [] });
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);

    await expect(session.snapshotA11y("c-fragment")).resolves.toEqual(
      fixedActionFailure("c-fragment", 1),
    );
    expect(session.generation).toBe(1);
  });

  it("fails closed when the main document changes at the same URL before its event arrives", async () => {
    let frameReads = 0;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        frameReads += 1;
        return Promise.resolve({
          frameTree: {
            frame: {
              id: "frame-1",
              loaderId: `loader-${frameReads}`,
              url: "https://example.com/",
            },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") return Promise.resolve({ nodes: [] });
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);

    await expect(session.snapshotA11y("c-loader")).resolves.toEqual(
      fixedActionFailure("c-loader", 1),
    );
  });

  it("fails closed when the document generation changes at the same URL during capture", async () => {
    let releaseTree!: (value: { nodes: unknown[] }) => void;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: {
            frame: { id: "frame-1", loaderId: "loader-1", url: "https://example.com/" },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") {
        return new Promise((resolve) => {
          releaseTree = resolve;
        });
      }
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);
    const snapshot = session.snapshotA11y("c-generation");
    await vi.waitFor(() => {
      expect(
        sendCommand.mock.calls.some((call) => call[1] === "Accessibility.getFullAXTree"),
      ).toBe(true);
    });

    await session.bumpGeneration();
    releaseTree({ nodes: [] });

    await expect(snapshot).resolves.toEqual(fixedActionFailure("c-generation", 1));
  });

  it("invalidates prior refs when the artifact capture fails before the closing identity read", async () => {
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: {
            frame: { id: "frame-1", loaderId: "loader-1", url: "https://example.com/" },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") {
        return Promise.reject(new Error("AX capture failed"));
      }
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.snapshotA11y("c-capture-failed")).resolves.toEqual(
      fixedActionFailure("c-capture-failed", 1),
    );
    expect(session.refCount).toBe(0);
    expect(session.generation).toBe(1);
  });

  it("invalidates prior refs when the closing identity read fails", async () => {
    let frameReads = 0;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        frameReads += 1;
        if (frameReads === 2) return Promise.reject(new Error("identity read failed"));
        return Promise.resolve({
          frameTree: {
            frame: { id: "frame-1", loaderId: "loader-1", url: "https://example.com/" },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") return Promise.resolve({ nodes: [] });
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);

    await expect(session.snapshotA11y("c-identity-failed")).resolves.toEqual(
      fixedActionFailure("c-identity-failed", 1),
    );
    expect(session.refCount).toBe(0);
    expect(session.generation).toBe(1);
  });

  it("does not publish refs when generation changes while the snapshot generation persists", async () => {
    let releaseFirstWrite!: () => void;
    let storageWrites = 0;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: {
            frame: { id: "frame-1", loaderId: "loader-1", url: "https://example.com/" },
          },
        });
      }
      if (method === "Accessibility.getFullAXTree") {
        return Promise.resolve({ nodes: ACTIONABLE_AX_TREE });
      }
      return Promise.resolve({});
    });
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockImplementation(() => {
            storageWrites += 1;
            if (storageWrites !== 1) return Promise.resolve();
            return new Promise<void>((resolve) => {
              releaseFirstWrite = resolve;
            });
          }),
        },
      },
      debugger: { sendCommand },
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    const snapshot = session.snapshotA11y("c-persist-race");
    await vi.waitFor(() => {
      expect(storageWrites).toBe(1);
    });

    const navigationBump = session.bumpGeneration();
    releaseFirstWrite();

    await expect(snapshot).resolves.toEqual(fixedActionFailure("c-persist-race", 2));
    await navigationBump;
    expect(session.refCount).toBe(0);
    expect(session.generation).toBe(2);
  });

  it("applies one 25s deadline across sequential identity, capture, persistence, and identity work", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      calls += 1;
      const call = calls;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (call === 3) {
            reject(new Error("late closing identity failure"));
            return;
          }
          if (method === "Page.getFrameTree") {
            resolve({
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: "loader-1",
                  url: "https://example.com/",
                },
              },
            });
            return;
          }
          resolve({ nodes: ACTIONABLE_AX_TREE });
        }, 10_000);
      });
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);
    seedTestRefs(session, [[testRef(0, 1), 42]]);
    const snapshot = session.snapshotA11y("c-aggregate-timeout");

    await vi.advanceTimersByTimeAsync(25_000);

    await expect(snapshot).resolves.toEqual(
      fixedActionFailure("c-aggregate-timeout", 1),
    );
    expect(sendCommand.mock.calls.map((call) => call[1])).toEqual([
      "Page.getFrameTree",
      "Accessibility.getFullAXTree",
      "Page.getFrameTree",
    ]);
    expect(session.refCount).toBe(0);

    // Let the losing browser promise reject after the aggregate race. Vitest
    // treats an unhandled rejection as a test failure.
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("spends the snapshot deadline while waiting in the CDP FIFO and never starts an expired capture", async () => {
    vi.useFakeTimers();
    const sendCommand = vi.fn();
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(7, TEST_SCOPE);
    const earlier = session.wait("c-earlier", "ms", 30_000);
    const snapshot = session.snapshotA11y("c-queued-timeout");

    await vi.advanceTimersByTimeAsync(25_000);

    await expect(snapshot).resolves.toEqual(
      fixedActionFailure("c-queued-timeout", 0, "timeout", true),
    );
    expect(sendCommand).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await earlier;
    await Promise.resolve();
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("binds screenshots to the same attached target identity", async () => {
    const sendCommand = vi.fn().mockImplementation((_target, method: string) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({
          frameTree: {
            frame: { id: "frame-1", loaderId: "loader-1", url: "https://example.com/" },
          },
        });
      }
      if (method === "Page.captureScreenshot") return Promise.resolve({ data: "QQ==" });
      return Promise.resolve({});
    });
    stubSnapshotBrowser(sendCommand);
    const session = await CdpSession.create(9, TEST_SCOPE);

    await expect(session.screenshot("c-shot")).resolves.toEqual({
      type: "screenshot_result",
      commandId: "c-shot",
      mime: "image/png",
      b64: "QQ==",
      tabId: 9,
      url: "https://example.com/",
    });
  });
});

describe("CdpSession ref target binding", () => {
  function stubActionableSnapshotBrowser(): void {
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      debugger: {
        sendCommand: vi.fn().mockImplementation((_target, method: string) => {
          if (method === "Page.getFrameTree") {
            return Promise.resolve({
              frameTree: {
                frame: {
                  id: "frame-1",
                  loaderId: "loader-1",
                  url: "https://example.com/",
                },
              },
            });
          }
          if (method === "Accessibility.getFullAXTree") {
            return Promise.resolve({ nodes: ACTIONABLE_AX_TREE });
          }
          return Promise.resolve({});
        }),
      },
    });
  }

  it("does not resolve a same-generation ref minted by another attachment", async () => {
    stubActionableSnapshotBrowser();
    const first = await CdpSession.create(7, "attachment-a");
    const second = await CdpSession.create(8, "attachment-b");
    const firstEvent = await first.snapshotA11y("c-first");
    const secondEvent = await second.snapshotA11y("c-second");
    if (firstEvent.type !== "snapshot_result" || secondEvent.type !== "snapshot_result") {
      throw new Error("expected snapshot results");
    }
    const firstRef = firstEvent.tree[0]?.ref;
    const secondRef = secondEvent.tree[0]?.ref;

    expect(firstRef).toBe("aattachment-a:s1e0");
    expect(secondRef).toBe("aattachment-b:s1e0");
    expect(second.resolveRef(firstRef ?? "")).toBeNull();
    expect(second.resolveRef(secondRef ?? "")?.backendNodeId).toBe(42);
  });

  it("rotates the ref namespace and invalidates the old map at a WS-session barrier", async () => {
    stubActionableSnapshotBrowser();
    const session = await CdpSession.create(7, "session-a");
    const firstEvent = await session.snapshotA11y("c-first");
    if (firstEvent.type !== "snapshot_result") throw new Error("expected snapshot result");
    const oldRef = firstEvent.tree[0]?.ref ?? "";

    await session.invalidateRefsForSessionChange("session-b");

    expect(session.resolveRef(oldRef)).toBeNull();
    expect(session.refCount).toBe(0);

    const secondEvent = await session.snapshotA11y("c-second");
    if (secondEvent.type !== "snapshot_result") throw new Error("expected snapshot result");
    expect(secondEvent.tree[0]?.ref).toBe("asession-b:s3e0");
  });

  it("finishes session invalidation even when generation persistence never settles", async () => {
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn(() => new Promise<void>(() => {})),
        },
      },
    });
    const session = await CdpSession.create(7, "session-a");
    const oldRef = "asession-a:s0e0";
    seedTestRefs(session, [[oldRef, 42]]);

    await expect(
      session.invalidateRefsForSessionChange("session-b"),
    ).resolves.toBeUndefined();

    expect(session.generation).toBe(1);
    expect(session.refCount).toBe(0);
    expect(session.resolveRef(oldRef)).toBeNull();
  });
});

describe("CdpSession unattended containment", () => {
  function containmentSession(): Promise<{
    session: CdpSession;
    sendCommand: ReturnType<typeof vi.fn>;
  }> {
    const sendCommand = vi.fn().mockResolvedValue({});
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      debugger: {
        sendCommand,
      },
    });
    return CdpSession.create(7, TEST_SCOPE).then((session) => ({
      session,
      sendCommand,
    }));
  }

  it("prechecks explicit navigation and permits only about:blank or an allowed origin", async () => {
    const { session, sendCommand } = await containmentSession();
    await session.enableUnattendedContainment(["https://allowed.example"]);

    expect(session.isAllowedTopLevelUrl("about:blank")).toBe(true);
    expect(session.isAllowedTopLevelUrl("https://allowed.example/path")).toBe(true);
    expect(session.isAllowedTopLevelUrl("https://blocked.example/")).toBe(false);
    await expect(
      session.navigate("blocked-nav", "https://blocked.example/"),
    ).resolves.toEqual(
      fixedActionFailure("blocked-nav", 0, "navigation_blocked", true, false),
    );
    expect(
      sendCommand.mock.calls.some((call) => call[1] === "Page.navigate"),
    ).toBe(false);
  });

  it("blocks top-level redirects/JavaScript navigation but permits iframes and subresources", async () => {
    const { session, sendCommand } = await containmentSession();
    session.mainFrameId = "main-frame";
    await session.enableUnattendedContainment(["https://allowed.example"]);

    await session.handleFetchRequestPaused({
      requestId: "top",
      request: { url: "https://blocked.example/redirect" },
      frameId: "main-frame",
      resourceType: "Document",
    });
    await session.handleFetchRequestPaused({
      requestId: "iframe",
      request: { url: "https://blocked.example/frame" },
      frameId: "child-frame",
      resourceType: "Document",
    });
    await session.handleFetchRequestPaused({
      requestId: "script",
      request: { url: "https://blocked.example/app.js" },
      frameId: "main-frame",
      resourceType: "Script",
    });

    expect(sendCommand.mock.calls).toContainEqual([
      { tabId: 7 },
      "Fetch.failRequest",
      { requestId: "top", errorReason: "BlockedByClient" },
    ]);
    expect(sendCommand.mock.calls).toContainEqual([
      { tabId: 7 },
      "Fetch.continueRequest",
      { requestId: "iframe" },
    ]);
    expect(sendCommand.mock.calls).toContainEqual([
      { tabId: 7 },
      "Fetch.continueRequest",
      { requestId: "script" },
    ]);
  });

  it("closes a paused related page target before resuming it", async () => {
    const { session, sendCommand } = await containmentSession();

    await session.handleAttachedTarget(undefined, {
      sessionId: "popup-session",
      targetInfo: { type: "page", targetId: "popup-target" },
    }, true);

    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 7 },
      "Target.closeTarget",
      { targetId: "popup-target" },
    );
    expect(
      sendCommand.mock.calls.some((call) => call[1] === "Runtime.runIfWaitingForDebugger"),
    ).toBe(false);
  });
});

describe("CdpSession page_request", () => {
  const origin = "https://shop.example";
  const request = { type: "page_request", commandId: "request", path: "/orders" } as const;
  const write = { ...request, origin, method: "POST" } as const;

  async function requestSession({
    allowedOrigins = [origin],
    writes = [],
    liveOrigin = origin,
    fetchPage = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ orders: [] })),
  }: {
    allowedOrigins?: string[];
    writes?: PageRequestWritePolicy;
    liveOrigin?: string;
    fetchPage?: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
  } = {}) {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation(async (_target, method: string, params: unknown) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-1", loaderId: "loader", url: `${origin}/checkout` } } };
      }
      if (method === "Runtime.callFunctionOn") {
        const call = params as { functionDeclaration: string; arguments: [{ value: unknown }] };
        const run = new Function("fetch", "self", "location", `return (${call.functionDeclaration});`)(
          fetchPage,
          { origin: liveOrigin },
          { origin: liveOrigin },
        ) as (data: unknown) => Promise<unknown>;
        return { result: { value: await run(call.arguments[0].value) } };
      }
      return liveRefResponse(method);
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    await session.enableUnattendedContainment(allowedOrigins, writes);
    return { session, fetchPage };
  }

  it("uses one credentialed same-origin GET with a data-only query and returns JSON", async () => {
    // #given
    const { session, fetchPage } = await requestSession();

    // #when
    const result = await session.pageRequest({ ...request, query: { search: 'a&b="c"', page: "2" } });

    // #then
    expect(result).toEqual({ type: "page_request_result", commandId: "request", status: 200, body: { orders: [] } });
    expect(fetchPage.mock.calls).toEqual([[
      `${origin}/orders?search=a%26b%3D%22c%22&page=2`,
      expect.objectContaining({ method: "GET", mode: "same-origin", credentials: "same-origin", redirect: "manual" }),
    ]]);
  });

  it.each(["https://other.example/orders", "//other.example/orders", "/\\other.example/orders"])(
    "refuses a cross-origin target %s even when both origins are allowed",
    async (path) => {
      // #given
      const { session, fetchPage } = await requestSession({ allowedOrigins: [origin, "https://other.example"] });

      // #when
      const result = await session.pageRequest({ ...request, path });

      // #then
      expect(result).toMatchObject({ ok: false, reason: "navigation_blocked" });
      expect(fetchPage).not.toHaveBeenCalled();
    },
  );

  it("refuses requests from a page outside the session origins", async () => {
    // #given
    const { session, fetchPage } = await requestSession({ allowedOrigins: ["https://other.example"] });

    // #when
    const result = await session.pageRequest(request);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "navigation_blocked" });
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("rechecks the live document origin before fetch", async () => {
    // #given
    const { session, fetchPage } = await requestSession({ liveOrigin: "https://other.example" });

    // #when
    const result = await session.pageRequest(request);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "navigation_blocked" });
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("enforces the write policy by exact method and endpoint before fetch", async () => {
    // #given
    const { session, fetchPage } = await requestSession({ writes: [{ origin, path: "/orders", method: "POST" }] });

    // #when
    const deniedMethod = await session.pageRequest({ ...write, method: "DELETE" });
    const deniedPath = await session.pageRequest({ ...write, path: "/orders/other" });
    const deniedQuery = await session.pageRequest({ ...write, query: { action: "submit" } });
    const permitted = await session.pageRequest({ ...write, body: { operation: "example" } });

    // #then
    expect(deniedMethod).toMatchObject({ ok: false, reason: "navigation_blocked" });
    expect(deniedPath).toMatchObject({ ok: false, reason: "navigation_blocked" });
    expect(deniedQuery).toMatchObject({ ok: false, reason: "navigation_blocked" });
    expect(permitted).toMatchObject({ type: "page_request_result", status: 200 });
    expect(fetchPage.mock.calls).toEqual([[
      `${origin}/orders`,
      expect.objectContaining({ method: "POST", body: '{"operation":"example"}' }),
    ]]);
  });

  it("requires the write rule's exact query and the granted origin", async () => {
    // #given
    const otherOrigin = "https://other.example";
    const { session, fetchPage } = await requestSession({
      allowedOrigins: [origin, otherOrigin],
      writes: [{ origin, path: "/orders", method: "POST", query: { shop: "1", view: "full" } }],
    });

    // #when
    const noQuery = await session.pageRequest(write);
    const extraQuery = await session.pageRequest({ ...write, query: { shop: "1", view: "full", next: "yes" } });
    const moved = await session.pageRequest({ ...write, origin: otherOrigin, query: { shop: "1", view: "full" } });
    const allowed = await session.pageRequest({ ...write, query: { view: "full", shop: "1" } });

    // #then
    expect([noQuery, extraQuery, moved]).toEqual(Array(3).fill(
      expect.objectContaining({ ok: false, reason: "navigation_blocked" }),
    ));
    expect(allowed).toMatchObject({ type: "page_request_result", status: 200 });
    expect(fetchPage.mock.calls).toEqual([[
      `${origin}/orders?shop=1&view=full`, expect.objectContaining({ method: "POST" }),
    ]]);
  });

  it.each([
    ["a redirect", () => Response.redirect("https://other.example/orders")],
    ["an empty 201", () => new Response(null, { status: 201, headers: { "content-type": "application/json" } })],
    ["an empty 204", () => new Response(null, { status: 204 })],
    ["non-JSON", () => new Response("ok")],
    ["invalid JSON", () => new Response("{", { headers: { "content-type": "application/json" } })],
    ["an oversized response", () => Response.json({ orders: "é".repeat(PAGE_REQUEST_BODY_MAX_BYTES / 2) })],
    ["a network failure", () => { throw new TypeError("network error"); }],
    ["an abort", () => { throw new DOMException("aborted", "AbortError"); }],
  ] as const)("reports an unknown write outcome after %s", async (_description, reply) => {
    // #given
    const fetchPage = vi.fn(async (_url: string, _init: RequestInit) => reply());
    const { session } = await requestSession({ fetchPage, writes: [{ origin, path: "/orders", method: "POST" }] });

    // #when
    const result = await session.pageRequest(write);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "outcome_unknown" });
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  it("reports an unknown write outcome when the deadline elapses after fetch starts", async () => {
    // #given
    vi.useFakeTimers();
    const fetchPage = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }));
    const { session } = await requestSession({ fetchPage, writes: [{ origin, path: "/orders", method: "POST" }] });

    // #when
    const result = session.pageRequest(write, Date.now() + 50);
    await vi.advanceTimersByTimeAsync(50);

    // #then
    await expect(result).resolves.toMatchObject({ ok: false, reason: "outcome_unknown" });
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  it("refuses a redirect response without issuing another fetch", async () => {
    // #given
    const fetchPage = vi.fn(async (_url: string, _init: RequestInit) => Response.redirect("https://other.example/orders"));
    const { session } = await requestSession({ fetchPage });

    // #when
    const result = await session.pageRequest(request);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "navigation_blocked" });
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  it("rejects a streamed JSON body larger than the result limit", async () => {
    // #given
    const fetchPage = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ orders: "é".repeat(PAGE_REQUEST_BODY_MAX_BYTES / 2) }),
    );
    const { session } = await requestSession({ fetchPage });

    // #when
    const result = await session.pageRequest(request);

    // #then
    expect(result).toMatchObject({ ok: false, reason: "result_too_large" });
  });
});

describe("CdpSession click safety", () => {
  async function clickWithHit(scale: number, frameSrc?: string) {
    const sendCommand = stubActionBrowser();
    sendCommand.mockImplementation(async (_target, method: string, params) => {
      const response = liveRefResponse(method, params);
      if (method === "Accessibility.getPartialAXTree") {
        const { nodes } = response as Protocol.Accessibility.GetPartialAXTreeResponse;
        nodes[0]!.role = { type: "role", value: "button" };
      }
      if (method === "DOM.describeNode") {
        const { node } = response as Protocol.DOM.DescribeNodeResponse;
        node.nodeName = "DIV";
        node.localName = "div";
        node.attributes = [];
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 0, pageY: 0, scale } };
      }
      if (method === "DOM.getNodeForLocation") {
        return { frameId: "frame-1", backendNodeId: frameSrc === undefined ? 42 : 43 };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: String(params.backendNodeId) } };
      }
      if (method === "Runtime.callFunctionOn" && params.arguments === undefined) {
        const probe = new Function(`return (${params.functionDeclaration});`)();
        const hit = params.objectId === "43" ? { localName: "iframe", src: frameSrc } : { localName: "div" };
        return { result: { value: probe.call(hit) } };
      }
      return response;
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    const ref = testRef(0, 1);
    seedTestRefs(session, [[ref, 42]], { role: "button" });
    const result = await session.click("click", ref);
    const pressed = sendCommand.mock.calls.some(([, method, params]) =>
      method === "Input.dispatchMouseEvent" && params?.type === "mousePressed");
    return { result, pressed };
  }

  it.each([
    ["https://embed.example/widget", "target_changed"],
    ["https://www.paypal.com/widget", "payment_refused"],
  ])("refuses a nested cross-origin iframe hit for %s", async (src, reason) => {
    const { result, pressed } = await clickWithHit(1, src);

    expect(result).toMatchObject({ ok: false, reason });
    expect(pressed).toBe(false);
  });

  it("refuses a press while the visual viewport is pinch-zoomed", async () => {
    const { result, pressed } = await clickWithHit(1.5);

    expect(result).toMatchObject({ ok: false, reason: "target_changed" });
    expect(pressed).toBe(false);
  });
});

describe("CdpSession OOPIF routing", () => {
  it("initializes nested iframe sessions and routes ref validation and actions through them", async () => {
    const sendCommand = vi.fn(
      async (
        target: { tabId: number; sessionId?: string },
        method: string,
        params?: { backendNodeId?: number; x?: number; y?: number },
      ) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: {
                id: target.sessionId === "child-session" ? "child-frame" : "main-frame",
                loaderId: "loader",
                url: "https://example.com/",
              },
            },
          };
        }
        if (method === "Accessibility.getPartialAXTree") {
          return {
            nodes: [
              {
                nodeId: "live-button",
                ignored: false,
                role: { type: "role", value: "button" },
                name: { type: "computedString", value: "Buy now" },
                backendDOMNodeId: params?.backendNodeId,
                properties: [
                  {
                    name: "focusable",
                    value: { type: "booleanOrUndefined", value: true },
                  },
                ],
              },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeId: 42,
              backendNodeId: 42,
              nodeType: 1,
              nodeName: "BUTTON",
              localName: "button",
              nodeValue: "",
              attributes: [],
              isScrollable: false,
            },
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        }
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { pageX: 200.25, pageY: 300.75, scale: 1 } };
        }
        if (method === "DOM.getNodeForLocation") {
          return params?.x === 205 && params?.y === 306
            ? { frameId: "child-frame", backendNodeId: 42 }
            : {};
        }
        return liveRefResponse(method, params);
      },
    );
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
      },
      debugger: { sendCommand },
    });
    const session = await CdpSession.create(7, TEST_SCOPE);

    await session.handleAttachedTarget(
      undefined,
      {
        sessionId: "child-session",
        targetInfo: { type: "iframe", targetId: "child-target" },
      },
      false,
    );
    session.replaceRefMap(
      new Map([
        [
          testRef(0, 1),
          {
            backendNodeId: 42,
            frameId: "child-frame",
            debuggerSessionId: "child-session",
            generation: 0,
            actions: new Set(["click", "inspect"]),
            fingerprint: {
              role: "button",
              name: "Buy now",
              tagName: "button",
              domMetadataKnown: true,
              hidden: false,
              disabled: false,
              readonly: false,
              editable: false,
              focusable: true,
              scrollable: false,
            },
            identity: "be:child-session:child-frame:42",
          },
        ],
      ]),
    );

    await expect(session.click("click-child", testRef(0, 1))).resolves.toMatchObject({
      ok: true,
    });
    expect(sendCommand.mock.calls).toContainEqual([
      { tabId: 7, sessionId: "child-session" },
      "Input.dispatchMouseEvent",
      expect.objectContaining({ type: "mousePressed", x: 4.75, y: 5.25 }),
    ]);
    expect(
      sendCommand.mock.calls
        .filter((call) =>
          [
            "Accessibility.getPartialAXTree",
            "DOM.describeNode",
            "Page.createIsolatedWorld",
            "DOM.resolveNode",
            "Runtime.callFunctionOn",
            "DOM.getBoxModel",
            "Page.getLayoutMetrics",
            "DOM.getNodeForLocation",
            "Input.dispatchMouseEvent",
          ].includes(call[1] as string),
        )
        .every((call) => call[0].sessionId === "child-session"),
    ).toBe(true);
    expect(
      sendCommand.mock.calls.some(
        (call) =>
          call[1] === "Target.setAutoAttach" &&
          call[0].sessionId === "child-session",
      ),
    ).toBe(true);
    session.frameSessions.set("grandchild-frame", {
      sessionId: "grandchild-session",
      targetId: "grandchild-target",
      frameId: "grandchild-frame",
      parentSessionId: "child-session",
      targetType: "iframe",
      ready: true,
    });
    session.frameSessions.set("great-grandchild-frame", {
      sessionId: "great-grandchild-session",
      targetId: "great-grandchild-target",
      frameId: "great-grandchild-frame",
      parentSessionId: "grandchild-session",
      targetType: "iframe",
      ready: true,
    });
    expect(session.handleDetachedTarget({ sessionId: "child-session" })).toBe(true);
    expect(session.frameSessions.has("child-frame")).toBe(false);
    expect(session.frameSessions.has("grandchild-frame")).toBe(false);
    expect(session.frameSessions.has("great-grandchild-frame")).toBe(false);
  });
});

describe("CdpSession user agent suffix", () => {
  const BROWSER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36";

  async function userAgentSession(): Promise<{
    session: CdpSession;
    sendCommand: ReturnType<typeof vi.fn>;
  }> {
    const sendCommand = vi.fn(async (_target: unknown, method: string) =>
      method === "Page.getFrameTree"
        ? { frameTree: { frame: { id: "child-target", loaderId: "loader", url: "https://shop.example/" } } }
        : {},
    );
    vi.stubGlobal("navigator", { userAgent: BROWSER_AGENT });
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      debugger: { sendCommand },
    });
    return { session: await CdpSession.create(7, TEST_SCOPE), sendCommand };
  }

  const overrideCalls = (sendCommand: ReturnType<typeof vi.fn>) =>
    sendCommand.mock.calls.filter((call) => call[1] === "Emulation.setUserAgentOverride");

  it("overrides the owned tab with the browser's own agent plus the suffix", async () => {
    const { session, sendCommand } = await userAgentSession();

    await session.enableUserAgentSuffix(" NomixFootprint");

    expect(overrideCalls(sendCommand)).toEqual([
      [{ tabId: 7 }, "Emulation.setUserAgentOverride", { userAgent: `${BROWSER_AGENT} NomixFootprint` }],
    ]);
  });

  it("overrides each auto-attached child session before resuming it", async () => {
    const { session, sendCommand } = await userAgentSession();
    await session.enableUserAgentSuffix(" NomixFootprint");
    sendCommand.mockClear();

    await session.handleAttachedTarget(undefined, {
      sessionId: "child-session",
      targetInfo: { type: "iframe", targetId: "child-target" },
    }, true);

    const methods = sendCommand.mock.calls.map((call) => call[1]);
    expect(overrideCalls(sendCommand)).toEqual([
      [
        { tabId: 7, sessionId: "child-session" },
        "Emulation.setUserAgentOverride",
        { userAgent: `${BROWSER_AGENT} NomixFootprint` },
      ],
    ]);
    expect(methods.indexOf("Emulation.setUserAgentOverride")).toBeLessThan(
      methods.indexOf("Runtime.runIfWaitingForDebugger"),
    );
  });

  it("overrides a child session that attached before the suffix was enabled", async () => {
    const { session, sendCommand } = await userAgentSession();
    await session.handleAttachedTarget(undefined, {
      sessionId: "child-session",
      targetInfo: { type: "iframe", targetId: "child-target" },
    }, true);
    sendCommand.mockClear();

    await session.enableUserAgentSuffix(" NomixFootprint");

    expect(overrideCalls(sendCommand).map((call) => call[0])).toEqual([
      { tabId: 7 },
      { tabId: 7, sessionId: "child-session" },
    ]);
  });

  it("leaves child sessions alone when no suffix was requested", async () => {
    const { session, sendCommand } = await userAgentSession();

    await session.handleAttachedTarget(undefined, {
      sessionId: "child-session",
      targetInfo: { type: "iframe", targetId: "child-target" },
    }, true);

    expect(overrideCalls(sendCommand)).toEqual([]);
  });
});

describe("CdpSession clearOriginData", () => {
  async function clearSession(
    allowedOrigins: string[] | null,
    failOrigin?: string,
  ): Promise<{ session: CdpSession; sendCommand: ReturnType<typeof vi.fn> }> {
    const sendCommand = vi.fn(async (_target: unknown, method: string, params?: { origin?: string }) => {
      if (method === "Storage.clearDataForOrigin" && params?.origin === failOrigin) {
        throw new Error("Permission denied");
      }
      return {};
    });
    vi.stubGlobal("browser", {
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      debugger: { sendCommand },
    });
    const session = await CdpSession.create(7, TEST_SCOPE);
    if (allowedOrigins !== null) await session.enableUnattendedContainment(allowedOrigins);
    sendCommand.mockClear();
    return { session, sendCommand };
  }

  it("clears cookies and site storage for each lease origin and no other data", async () => {
    // #given a lease over two origins
    const { session, sendCommand } = await clearSession(["https://shop.example", "https://pay.example"]);

    // #when
    const result = await session.clearOriginData("clear");

    // #then only per-origin clears run: no browser-wide cookie or storage clear
    const storageTypes = "cookies,local_storage,indexeddb,cache_storage";
    expect(sendCommand.mock.calls).toEqual([
      [{ tabId: 7 }, "Storage.clearDataForOrigin", { origin: "https://shop.example", storageTypes }],
      [{ tabId: 7 }, "Storage.clearDataForOrigin", { origin: "https://pay.example", storageTypes }],
    ]);
    expect(result).toMatchObject({ type: "action_result", commandId: "clear", ok: true });
  });

  it("fails after attempting every origin when one clear is refused", async () => {
    const { session, sendCommand } = await clearSession(
      ["https://shop.example", "https://pay.example"],
      "https://shop.example",
    );

    const result = await session.clearOriginData("clear");

    expect(sendCommand).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ type: "action_result", commandId: "clear", ok: false, reason: "action_failed" });
  });

  it("refuses without a lease origin policy and clears nothing", async () => {
    const { session, sendCommand } = await clearSession(null);

    const result = await session.clearOriginData("clear");

    expect(sendCommand).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: "action_result", commandId: "clear", ok: false, reason: "action_failed" });
  });
});
