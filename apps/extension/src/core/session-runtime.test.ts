import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStorageArea } from "./dedupe";
import { SessionRuntime, type RuntimeAssignment, type RuntimeHost } from "./session-runtime";

const ASSIGNMENT: RuntimeAssignment = {
  sessionId: "session-1",
  leaseId: "lease-1",
  leaseEpoch: 1,
  browserEpoch: "epoch-1",
  allowedOrigins: ["https://example.com"],
  policyVersion: 1,
  tabId: 7,
  windowId: 3,
};

function host(): RuntimeHost & { onFenced: ReturnType<typeof vi.fn> } {
  return {
    serviceOrigin: () => "https://understudy.example",
    browserEpoch: () => "epoch-1",
    isCurrent: () => true,
    onFenced: vi.fn(async () => {}),
    onTabChanged: vi.fn(async () => {}),
  };
}

function stubBrowser(
  remove: () => Promise<void>,
  getAll: () => Promise<Array<{ id?: number }>> = vi.fn(async () => []),
  storage: SessionStorageArea = {
    get: vi.fn(async () => ({})),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
): void {
  vi.stubGlobal("browser", {
    storage: { session: storage },
    windows: { remove: vi.fn(remove), getAll },
    debugger: { sendCommand: vi.fn(async () => ({})) },
    runtime: { getManifest: () => ({ version: "0.1.0" }) },
    tabs: { get: vi.fn(async () => ({ active: true })) },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SessionRuntime close fencing", () => {
  it("never downgrades release or discard cleanup ownership", () => {
    stubBrowser(async () => {});
    const release = new SessionRuntime(
      { ...ASSIGNMENT, cleanupIntent: "release" },
      host(),
    );
    release.beginCleanup("recover");
    expect(release.assignment.cleanupIntent).toBe("release");

    const discard = new SessionRuntime(
      { ...ASSIGNMENT, cleanupIntent: "discard" },
      host(),
    );
    discard.beginCleanup("release");
    expect(discard.assignment.cleanupIntent).toBe("discard");
  });

  it("does not let an intentional debugger detach revoke ownership before tab removal", async () => {
    let confirmRemoval!: () => void;
    stubBrowser(
      () =>
        new Promise<void>((resolve) => {
          confirmRemoval = resolve;
        }),
    );
    const runtimeHost = host();
    const runtime = new SessionRuntime(ASSIGNMENT, runtimeHost);

    const closing = runtime.close(true);
    await runtime.onDebuggerDetach();
    expect(runtimeHost.onFenced).not.toHaveBeenCalled();
    confirmRemoval();
    await expect(closing).resolves.toBe(true);
  });

  it("uses one physical-window closure for concurrent session cleanup", async () => {
    let confirmRemoval!: () => void;
    let markRemovalStarted!: () => void;
    const removalStarted = new Promise<void>((resolve) => {
      markRemovalStarted = resolve;
    });
    const remove = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          markRemovalStarted();
          confirmRemoval = resolve;
        }),
    );
    stubBrowser(remove);
    const runtime = new SessionRuntime(ASSIGNMENT, host());

    const first = runtime.close(true);
    await removalStarted;
    const second = runtime.close(true);
    expect(remove).toHaveBeenCalledOnce();
    confirmRemoval();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(remove).toHaveBeenCalledOnce();
  });

  it("refuses to confirm cleanup when Chrome reports the owned window still exists", async () => {
    stubBrowser(
      async () => {
        throw new Error("remove failed");
      },
      vi.fn(async () => [{ id: ASSIGNMENT.windowId }]),
    );
    const runtime = new SessionRuntime(ASSIGNMENT, host());

    await expect(runtime.close(true)).resolves.toBe(false);
  });

  it("fails closed when Chrome cannot enumerate windows after removal fails", async () => {
    stubBrowser(
      async () => {
        throw new Error("remove failed");
      },
      vi.fn(async () => {
        throw new Error("window inventory unavailable");
      }),
    );
    const runtime = new SessionRuntime(ASSIGNMENT, host());

    await expect(runtime.close(true)).resolves.toBe(false);
  });
});

describe("SessionRuntime dialog handling", () => {
  it("answers Page.handleJavaScriptDialog without waiting for a stalled outbox write", async () => {
    let markSetStarted!: () => void;
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve;
    });
    let releaseSet!: () => void;
    const setBlocked = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    const values: Record<string, unknown> = {};
    const storage: SessionStorageArea = {
      get: vi.fn(async (key: string) => ({ [key]: values[key] })),
      set: vi.fn(async (items: Record<string, unknown>) => {
        markSetStarted();
        await setBlocked;
        Object.assign(values, items);
      }),
      remove: vi.fn(async (key: string) => {
        delete values[key];
      }),
    };
    stubBrowser(async () => {}, vi.fn(), storage);
    const runtime = new SessionRuntime(ASSIGNMENT, host());
    const cdpSend = vi.fn(async () => {});
    const send = vi.fn();
    Object.assign(runtime, {
      cdp: {
        currentUrl: "https://example.com/",
        mainFrameId: "main",
        send: cdpSend,
      },
      send,
    });

    const handling = runtime.onCdpEvent({ tabId: 7 }, "Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Continue?",
      url: "https://example.com/",
    });
    await setStarted;

    expect(cdpSend).toHaveBeenCalledWith("Page.handleJavaScriptDialog", {
      accept: false,
    });
    expect(send).not.toHaveBeenCalled();

    releaseSet();
    await handling;
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "dialog",
        dialogType: "confirm",
        disposition: "dismiss",
      }),
    );
  });
});

describe("SessionRuntime write journal", () => {
  const journalKey = `understudy:journal:${ASSIGNMENT.sessionId}`;
  const { leaseId, leaseEpoch, browserEpoch } = ASSIGNMENT;
  const fence = { leaseId, leaseEpoch, browserEpoch };
  const clickCommand = { type: "click", commandId: "command-1", ref: "ref-1" } as const;
  const attempt = {
    ...fence,
    attemptId: "attempt-1",
    commandId: clickCommand.commandId,
    requestFingerprint: "a".repeat(64),
  };
  const event = { type: "action_result", commandId: "command-1", ok: true } as const;
  const result = {
    type: "command_result",
    ...fence,
    attemptId: "attempt-1",
    commandId: "command-1",
    event,
  };

  function stubWriteStorage() {
    const values: Record<string, unknown> = {};
    const storage = {
      get: vi.fn(async (key: string) => ({ [key]: values[key] })),
      set: vi.fn(async (items: Record<string, unknown>) => {
        Object.assign(values, items);
      }),
      remove: vi.fn(async (key: string) => {
        delete values[key];
      }),
    };
    stubBrowser(async () => {}, vi.fn(), storage);
    vi.stubGlobal("navigator", { userAgent: "test-browser" });
    return { storage, values };
  }

  function createClickRuntime() {
    const runtime = new SessionRuntime(ASSIGNMENT, host());
    const click = vi.fn(async (_commandId: string, _ref: string) => event);
    const peerSend = vi.fn((_frame: unknown) => true);
    Object.assign(runtime, { cdp: { click }, peer: { send: peerSend } });
    return { runtime, click, peerSend };
  }

  function writeGrant() {
    return {
      type: "write_grant",
      ...fence,
      attemptId: attempt.attemptId,
      deadlineAt: new Date(Date.now() + 10_000).toISOString(),
      command: clickCommand,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("executes a granted click once and persists its result before replying", async () => {
    const { values } = stubWriteStorage();
    const { runtime, click, peerSend } = createClickRuntime();
    let recordsAtClick: unknown;
    let recordsAtReply: unknown;
    click.mockImplementationOnce(async () => {
      recordsAtClick = values[journalKey];
      return event;
    });
    peerSend.mockImplementation(() => {
      recordsAtReply = values[journalKey];
      return true;
    });
    await runtime.journal.prepare(attempt);
    const grant = writeGrant();

    await runtime["onServerFrame"](grant);
    await runtime["onServerFrame"](grant);

    expect(click).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledWith("command-1", "ref-1");
    expect(recordsAtClick).toEqual([{ ...attempt, state: "started" }]);
    expect(recordsAtReply).toEqual([{ ...attempt, state: "completed_unacked", event }]);
    expect(peerSend.mock.calls).toEqual([[result]]);
  });

  it("executes a page request write once after a matching prepare and concurrent grants", async () => {
    // #given
    const { values } = stubWriteStorage();
    const runtime = new SessionRuntime(ASSIGNMENT, host());
    const command = {
      type: "page_request", commandId: attempt.commandId, path: "/orders", method: "POST", origin: "https://shop.example",
    } as const;
    const response = { type: "page_request_result", commandId: command.commandId, status: 201, body: { count: 1 } } as const;
    const pageRequest = vi.fn(async () => response);
    const peerSend = vi.fn((_frame: unknown) => true);
    Object.assign(runtime, { cdp: { pageRequest }, peer: { send: peerSend } });
    const grant = { ...writeGrant(), command };

    // #when
    await runtime["onServerFrame"]({ type: "command", ...fence, attemptId: attempt.attemptId, deadlineAt: grant.deadlineAt, command });
    await runtime["onServerFrame"](grant);
    expect(pageRequest).not.toHaveBeenCalled();
    await runtime["onServerFrame"]({ type: "write_prepare", ...attempt, deadlineAt: grant.deadlineAt, commandType: "page_request" });
    await Promise.all([runtime["onServerFrame"](grant), runtime["onServerFrame"](grant)]);

    // #then
    expect(pageRequest).toHaveBeenCalledExactlyOnceWith(command, Date.parse(grant.deadlineAt));
    expect(peerSend.mock.calls.at(-1)).toEqual([{ ...result, event: response }]);
    expect(values[journalKey]).toEqual([{
      ...attempt,
      commandType: "page_request",
      state: "completed_unacked",
      event: { type: "page_request_result", commandId: command.commandId, status: 201, bodyUnavailable: true },
    }]);
  });

  it("journals an ambiguous page request write as unknown and blocks another grant", async () => {
    // #given
    const { values } = stubWriteStorage();
    const runtime = new SessionRuntime(ASSIGNMENT, host());
    const prepared = { ...attempt, commandType: "page_request" } as const;
    const command = {
      type: "page_request", commandId: attempt.commandId, path: "/orders", method: "POST", origin: "https://shop.example",
    } as const;
    const response = {
      type: "action_result", commandId: command.commandId, ok: false, reason: "outcome_unknown",
    } as const;
    const pageRequest = vi.fn(async () => response);
    const peerSend = vi.fn((_frame: unknown) => true);
    Object.assign(runtime, { cdp: { pageRequest }, peer: { send: peerSend } });
    const grant = { ...writeGrant(), command };
    await runtime.journal.prepare(prepared);

    // #when
    await runtime["onServerFrame"](grant);
    const next = { ...prepared, attemptId: "attempt-2", commandId: "command-2" };
    await runtime.journal.prepare(next);
    await runtime["onServerFrame"]({
      ...grant, attemptId: next.attemptId, command: { ...command, commandId: next.commandId },
    });

    // #then
    expect(values[journalKey]).toMatchObject([
      { ...prepared, state: "unknown" },
      { ...next, state: "prepared" },
    ]);
    expect(peerSend.mock.calls).toEqual([[{ ...result, event: response }]]);
    expect(pageRequest).toHaveBeenCalledOnce();
  });

  it("marks a click with no durable result unknown after eviction without retrying or replaying it", async () => {
    const { storage, values } = stubWriteStorage();
    const { runtime, click, peerSend } = createClickRuntime();
    click.mockImplementationOnce(async () => {
      storage.set.mockRejectedValueOnce(new Error("journal persist failed"));
      return event;
    });
    await runtime.journal.prepare(attempt);

    await expect(runtime["onServerFrame"](writeGrant())).rejects.toThrow(
      "journal persist failed",
    );
    expect(click).toHaveBeenCalledOnce();
    expect(peerSend).not.toHaveBeenCalled();
    expect(values[journalKey]).toEqual([{ ...attempt, state: "started" }]);

    const restored = createClickRuntime();
    await restored.runtime["onOpen"]();
    const grant = writeGrant();
    await restored.runtime["onServerFrame"](grant);
    await restored.runtime["onServerFrame"]({
      type: "write_prepare",
      ...fence,
      attemptId: "attempt-2",
      commandId: "command-2",
      commandType: "click",
      deadlineAt: grant.deadlineAt,
      requestFingerprint: "b".repeat(64),
    });

    expect(values[journalKey]).toEqual([{ ...attempt, state: "unknown" }]);
    expect(restored.click).not.toHaveBeenCalled();
    expect(restored.peerSend.mock.calls).toEqual([
      [expect.objectContaining({ type: "hello" })],
    ]);
  });

  it("replays a completed click result on open without executing the click", async () => {
    stubWriteStorage();
    const previous = new SessionRuntime(ASSIGNMENT, host());
    await previous.journal.prepare(attempt);
    await previous.journal.markStarted(attempt.attemptId);
    await previous.journal.markCompleted(attempt.attemptId, event);
    const { runtime, click, peerSend } = createClickRuntime();

    await runtime["onOpen"]();

    const hello = expect.objectContaining({ type: "hello" });
    expect(peerSend.mock.calls).toEqual([[hello], [result]]);
    peerSend.mockClear();
    await runtime["onServerFrame"]({
      type: "result_ack",
      attemptId: attempt.attemptId,
      commandId: clickCommand.commandId,
    });
    await runtime["onOpen"]();

    expect(peerSend.mock.calls).toEqual([[hello]]);
    expect(click).not.toHaveBeenCalled();
  });
});
