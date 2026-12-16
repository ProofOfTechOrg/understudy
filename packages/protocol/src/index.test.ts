import { describe, it, expect } from "vitest";
import {
  A11yNodeSchema,
  ATTENDED_PROTOCOL_CAPABILITIES,
  CommandSchema,
  CommandRequestSchema,
  DeviceControlClientFrameSchema,
  DeviceControlServerFrameSchema,
  DialogRecordSchema,
  EventSchema,
  PAGE_REQUEST_BODY_MAX_BYTES,
  PROTOCOL_CAPABILITIES,
  PROTOCOL_VERSION,
  SessionClientFrameSchema,
  SessionServerFrameSchema,
  WS_CLOSE_REPLACED,
  WS_CLOSE_SESSION_TERMINAL,
  isCommandResultEvent,
  isCommandType,
  isWriteCommand,
  parseCommand,
  safeParseCommand,
  safeParseEvent,
  WRITE_COMMAND_TYPES,
  type Command,
} from "./index";

describe("WebSocket close codes", () => {
  it("exports the stable replacement and terminal-session codes", () => {
    expect(WS_CLOSE_REPLACED).toBe(4001);
    expect(WS_CLOSE_SESSION_TERMINAL).toBe(4003);
  });
});

describe("command result correlation", () => {
  it("accepts only result types produced by the corresponding command", () => {
    expect(isCommandResultEvent("snapshot", "snapshot_result")).toBe(true);
    expect(isCommandResultEvent("snapshot", "screenshot_result")).toBe(true);
    expect(isCommandResultEvent("capture_elements", "elements_result")).toBe(true);
    expect(isCommandResultEvent("find_elements", "elements_result")).toBe(true);
    expect(isCommandResultEvent("inspect_elements", "elements_result")).toBe(true);
    expect(isCommandResultEvent("continue_elements", "elements_result")).toBe(true);
    expect(isCommandResultEvent("get_tabs", "tabs_result")).toBe(true);
    expect(isCommandResultEvent("page_request", "page_request_result")).toBe(true);
    expect(isCommandResultEvent("page_request", "action_result")).toBe(true);
    expect(isCommandResultEvent("click", "page_request_result")).toBe(false);
    expect(isCommandResultEvent("fill_secret", "action_result")).toBe(false);
    expect(isCommandType("fill_secret")).toBe(false);
  });
});

describe("CommandSchema", () => {
  it("parses a valid snapshot command", () => {
    const cmd = { type: "snapshot", commandId: "c1", mode: "a11y" };
    expect(parseCommand(cmd)).toEqual(cmd);
  });

  it("rejects a command missing commandId", () => {
    expect(safeParseCommand({ type: "click", ref: "r1" }).success).toBe(false);
  });

  it("rejects an unknown command type", () => {
    expect(safeParseCommand({ type: "explode", commandId: "c1" }).success).toBe(false);
  });

  it("rejects navigate with a non-URL", () => {
    expect(
      safeParseCommand({ type: "navigate", commandId: "c1", url: "not a url" }).success,
    ).toBe(false);
  });

  it("accepts navigate with a real URL", () => {
    const cmd = { type: "navigate", commandId: "c1", url: "https://example.com/" };
    expect(CommandSchema.parse(cmd)).toEqual(cmd);
  });

  it("parses bounded semantic element commands", () => {
    const commands = [
      {
        type: "capture_elements",
        commandId: "capture",
        scope: "viewport",
        view: "interactive",
        limit: 200,
        changesOnly: true,
      },
      {
        type: "find_elements",
        commandId: "find",
        query: "Pay now",
        roles: ["button", "link"],
        match: "contains",
        includeHidden: false,
        limit: 50,
      },
      {
        type: "inspect_elements",
        commandId: "inspect",
        ref: "opaque-ref",
        depth: 8,
        limit: 200,
        includeBounds: true,
      },
      { type: "continue_elements", commandId: "next", cursor: "opaque-cursor" },
    ];
    for (const command of commands) expect(parseCommand(command)).toEqual(command);
  });

  it("enforces semantic query, role, depth, and result limits strictly", () => {
    expect(
      safeParseCommand({
        type: "find_elements",
        commandId: "find",
        query: "😀".repeat(65),
        roles: [],
        match: "contains",
        includeHidden: false,
        limit: 20,
      }).success,
    ).toBe(false);
    expect(
      safeParseCommand({
        type: "find_elements",
        commandId: "find",
        query: "Pay",
        roles: Array.from({ length: 9 }, (_, index) => `role-${index}`),
        match: "contains",
        includeHidden: false,
        limit: 20,
      }).success,
    ).toBe(false);
    expect(
      safeParseCommand({
        type: "inspect_elements",
        commandId: "inspect",
        ref: "ref",
        depth: 9,
        limit: 80,
        includeBounds: false,
      }).success,
    ).toBe(false);
  });

  it("rejects retired local card commands", () => {
    const list = { type: "list_cards", commandId: "c1" };
    const submit = {
      type: "submit_card",
      commandId: "c2",
      cardAlias: "travel-card",
      numberRef: "number-ref",
      expiry: { kind: "combined", ref: "expiry-ref" },
      cvvRef: "cvv-ref",
      submitRef: "submit-ref",
    };

    expect(CommandSchema.safeParse(list).success).toBe(false);
    expect(CommandSchema.safeParse(submit).success).toBe(false);
  });

  it("rejects fill_secret", () => {
    expect(
      safeParseCommand({
        type: "fill_secret",
        commandId: "c1",
        ref: "opaque-ref",
        secretRef: "vault://x",
      }).success,
    ).toBe(false);
  });

  it("parses a valid resolve_ref command", () => {
    const cmd = { type: "resolve_ref", commandId: "c1", ref: "opaque-ref" };
    expect(parseCommand(cmd)).toEqual(cmd);
  });

  it("rejects resolve_ref missing ref", () => {
    expect(safeParseCommand({ type: "resolve_ref", commandId: "c1" }).success).toBe(false);
  });

  it("rejects unknown fields instead of silently stripping them", () => {
    expect(
      safeParseCommand({ type: "get_tabs", commandId: "c1", unexpected: true }).success,
    ).toBe(false);
  });

  it("enforces bounded IDs, refs, text, keys, and URLs", () => {
    expect(safeParseCommand({ type: "get_tabs", commandId: "x".repeat(129) }).success).toBe(false);
    expect(
      safeParseCommand({ type: "click", commandId: "c", ref: "r".repeat(257) }).success,
    ).toBe(false);
    expect(
      safeParseCommand({
        type: "type",
        commandId: "c",
        ref: "r",
        text: "t".repeat(64 * 1024 + 1),
      }).success,
    ).toBe(false);
    expect(
      safeParseCommand({ type: "key", commandId: "c", keys: "k".repeat(257) }).success,
    ).toBe(false);
    expect(
      safeParseCommand({
        type: "navigate",
        commandId: "c",
        url: `https://example.com/${"x".repeat(8 * 1024)}`,
      }).success,
    ).toBe(false);
  });

  it("applies KiB limits to UTF-8 bytes rather than JavaScript code units", () => {
    expect(
      safeParseCommand({
        type: "type",
        commandId: "c",
        ref: "r",
        text: "😀".repeat(16 * 1024 + 1),
      }).success,
    ).toBe(false);
    expect(
      DialogRecordSchema.safeParse({
        dialogId: "dialog-1",
        occurredAt: "2026-07-26T00:00:00.000Z",
        tabId: 1,
        dialogType: "alert",
        message: "😀".repeat(1024 + 1),
        url: "https://example.com/",
        disposition: "accept",
      }).success,
    ).toBe(false);
  });

  it("requires wait.ms and forbids wait values for the other modes", () => {
    expect(safeParseCommand({ type: "wait", commandId: "c", for: "ms" }).success).toBe(false);
    expect(
      safeParseCommand({ type: "wait", commandId: "c", for: "ms", value: 20_001 }).success,
    ).toBe(false);
    expect(
      safeParseCommand({ type: "wait", commandId: "c", for: "load", value: 1 }).success,
    ).toBe(false);
    expect(
      safeParseCommand({ type: "wait", commandId: "c", for: "ms", value: 20_000 }).success,
    ).toBe(true);
  });
});

describe("CommandRequestSchema", () => {
  it("rejects truthy-looking dryRun values and unknown request fields", () => {
    const command = { type: "click", commandId: "c", ref: "r" };
    expect(CommandRequestSchema.safeParse({ command, dryRun: "true" }).success).toBe(false);
    expect(
      CommandRequestSchema.safeParse({ command, dryRun: false, unexpected: 1 }).success,
    ).toBe(false);
  });
});

describe("isWriteCommand", () => {
  it("classifies writes vs reads", () => {
    const click: Command = { type: "click", commandId: "c1", ref: "r1" };
    const snap: Command = { type: "snapshot", commandId: "c2", mode: "a11y" };
    expect(isWriteCommand(click)).toBe(true);
    expect(isWriteCommand(snap)).toBe(false);
  });

  it("classifies resolve_ref as a read - the dry-run probe must run freely", () => {
    const probe: Command = { type: "resolve_ref", commandId: "c1", ref: "opaque-ref" };
    expect(isWriteCommand(probe)).toBe(false);
  });

  it("classifies scroll and switch_tab as writes - user-visible side effects, not DOM reads", () => {
    // Both change what the user's real browser shows, so a dry-run must
    // simulate (not perform) them and a retry must replay (not repeat) them -
    // scroll's relative dy would otherwise double-scroll on a lost-response retry.
    const scroll: Command = { type: "scroll", commandId: "c1", dy: 100 };
    const switchTab: Command = { type: "switch_tab", commandId: "c2", tabId: 3 };
    expect(isWriteCommand(scroll)).toBe(true);
    expect(isWriteCommand(switchTab)).toBe(true);
  });

  it("agrees with WRITE_COMMAND_TYPES for fixed command types and a page request write", () => {
    // #given representative commands
    const representatives: Command[] = [
      { type: "snapshot", commandId: "c", mode: "a11y" },
      { type: "navigate", commandId: "c", url: "https://example.com/" },
      { type: "click", commandId: "c", ref: "r" },
      { type: "type", commandId: "c", ref: "r", text: "t" },
      { type: "key", commandId: "c", keys: "Enter" },
      { type: "scroll", commandId: "c", dy: 10 },
      { type: "wait", commandId: "c", for: "load" },
      { type: "resolve_ref", commandId: "c", ref: "r" },
      { type: "get_tabs", commandId: "c" },
      { type: "switch_tab", commandId: "c", tabId: 1 },
      { type: "page_request", commandId: "c", origin: "https://shop.example", path: "/orders", method: "POST" },
    ];

    // #then
    for (const cmd of representatives) {
      expect(isWriteCommand(cmd)).toBe(
        (WRITE_COMMAND_TYPES as readonly string[]).includes(cmd.type),
      );
    }
    expect(new Set(WRITE_COMMAND_TYPES).size).toBe(WRITE_COMMAND_TYPES.length);
  });
});

describe("page_request protocol", () => {
  const command = { type: "page_request", commandId: "request", path: "/orders" } as const;
  const fence = { attemptId: "attempt", deadlineAt: "2030-01-01T00:00:00.000Z" };

  it.each([undefined, "GET"] as const)("treats method %s as a read and rejects it in a write grant", (method) => {
    // #given
    const read = parseCommand({ ...command, ...(method === undefined ? {} : { method }) });

    // #then
    expect(isWriteCommand(read)).toBe(false);
    expect(SessionServerFrameSchema.safeParse({ type: "command", ...fence, command: read }).success).toBe(true);
    expect(SessionServerFrameSchema.safeParse({ type: "write_grant", ...fence, command: read }).success).toBe(false);
  });

  it("requires a write grant for a page_request that changes state", () => {
    // #given
    const write = { ...command, origin: "https://shop.example", method: "POST", body: { operation: "example" } };

    // #then
    expect(SessionServerFrameSchema.safeParse({ type: "command", ...fence, command: write }).success).toBe(false);
    const grant = { type: "write_grant", ...fence, command: write };
    expect(SessionServerFrameSchema.parse(grant)).toEqual(grant);
    expect(SessionServerFrameSchema.safeParse({
      type: "write_prepare", ...fence, commandId: command.commandId,
      commandType: "page_request", requestFingerprint: "a".repeat(64),
    }).success).toBe(true);
  });

  it.each([
    ["a body with the default method", { body: { operation: "example" } }],
    ["a caller-supplied header", { method: "GET", headers: { authorization: "synthetic" } }],
    ["a code field", { method: "POST", origin: "https://shop.example", code: "synthetic" }],
    ["an oversized JSON body", { method: "POST", origin: "https://shop.example", body: "é".repeat(PAGE_REQUEST_BODY_MAX_BYTES / 2) }],
    ["a write with no origin", { method: "POST" }],
    ["a write with an origin that includes a path", { method: "POST", origin: "https://shop.example/checkout" }],
    ["a query method override", { method: "POST", origin: "https://shop.example", query: { _method: "DELETE" } }],
    ["a body method override", { method: "POST", origin: "https://shop.example", body: { _method: "DELETE" } }],
  ] as const)("rejects %s", (_label, fields) => {
    expect(CommandSchema.safeParse({ ...command, ...fields }).success).toBe(false);
  });

  it("refuses a write rule outside its provisioned lease origins", () => {
    // #given
    const provision = {
      type: "provision",
      sessionId: "session",
      leaseId: "lease",
      browserEpoch: "browser",
      leaseEpoch: 1,
      policyVersion: 1,
      sessionTicket: "synthetic",
      allowedOrigins: ["https://shop.example"],
    };
    const rule = { origin: "https://shop.example", path: "/orders", method: "POST", query: { scope: "local" } };

    // #then
    expect(DeviceControlServerFrameSchema.safeParse({ ...provision, pageRequestWrites: [rule] }).success).toBe(true);
    expect(DeviceControlServerFrameSchema.safeParse({
      ...provision, pageRequestWrites: [{ ...rule, origin: "https://other.example" }],
    }).success).toBe(false);
  });
});

describe("origin data clear", () => {
  it("parses clear_origin_data as a non-write command that carries no origin list", () => {
    // #given
    const command = { type: "clear_origin_data", commandId: "clear" };

    // #then
    expect(CommandSchema.safeParse(command).success).toBe(true);
    expect(CommandSchema.safeParse({ ...command, origins: ["https://shop.example"] }).success).toBe(false);
    expect(isWriteCommand(command as Command)).toBe(false);
    expect(isCommandResultEvent("clear_origin_data", "action_result")).toBe(true);
    expect(PROTOCOL_CAPABILITIES).toContain("origin-data-clear-v1");
    expect(ATTENDED_PROTOCOL_CAPABILITIES).not.toContain("origin-data-clear-v1");
  });
});

describe("user agent suffix", () => {
  const provision = {
    type: "provision",
    sessionId: "session",
    leaseId: "lease",
    browserEpoch: "browser",
    leaseEpoch: 1,
    policyVersion: 1,
    sessionTicket: "synthetic",
    allowedOrigins: ["https://shop.example"],
  };

  it("accepts a printable ASCII suffix on the provision frame", () => {
    expect(DeviceControlServerFrameSchema.safeParse({ ...provision, userAgentSuffix: " NomixFootprint" }).success).toBe(true);
    expect(DeviceControlServerFrameSchema.safeParse(provision).success).toBe(true);
    expect(PROTOCOL_CAPABILITIES).toContain("user-agent-v1");
    expect(ATTENDED_PROTOCOL_CAPABILITIES).not.toContain("user-agent-v1");
  });

  it.each(["", " bad\r\nx-header: 1", " é", " ".repeat(65)])("rejects the suffix %j", (userAgentSuffix) => {
    expect(DeviceControlServerFrameSchema.safeParse({ ...provision, userAgentSuffix }).success).toBe(false);
  });
});

describe("EventSchema", () => {
  it("round-trips an accessibility snapshot with its attached target identity", () => {
    const ev = {
      type: "snapshot_result",
      commandId: "c1",
      tree: [],
      tabId: 7,
      url: "https://example.com/",
    };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("rejects a snapshot result without its attached target identity", () => {
    expect(
      safeParseEvent({ type: "snapshot_result", commandId: "c1", tree: [] }).success,
    ).toBe(false);
  });

  it("rejects a snapshot result with an invalid attached tab id", () => {
    expect(
      safeParseEvent({
        type: "snapshot_result",
        commandId: "c1",
        tree: [],
        tabId: -1,
        url: "https://example.com/",
      }).success,
    ).toBe(false);
  });

  it("round-trips an action_result", () => {
    const ev = { type: "action_result", commandId: "c1", ok: true, url: "https://example.com/" };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("round-trips fixed protocol-3 action metadata", () => {
    const event = {
      type: "action_result",
      commandId: "c1",
      ok: false,
      reason: "target_changed",
      generation: 7,
      refsStale: true,
      refreshRecommended: true,
    };
    expect(EventSchema.parse(event)).toEqual(event);
  });

  it("round-trips a strict bounded semantic result", () => {
    const event = {
      type: "elements_result",
      commandId: "capture",
      operation: "snapshot",
      status: "ok",
      tabId: 7,
      url: "https://example.com/",
      snapshot: {
        id: "snapshot-1",
        generation: 3,
        capturedAt: "2026-08-03T00:00:00.000Z",
        scope: "viewport",
        view: "interactive",
        coverage: "complete",
      },
      elements: [
        {
          ref: "opaque-ref",
          role: "button",
          category: "interactive",
          name: "Pay",
          depth: 1,
          visibility: "viewport",
          actions: ["click", "key", "inspect"],
          states: { disabled: false, pressed: "mixed" },
        },
      ],
      page: { returned: 1, available: 1, hasMore: false },
      delta: { requested: true, applied: false, added: 0, changed: 0, removed: 0 },
    };
    expect(EventSchema.parse(event)).toEqual(event);
  });

  it("rejects semantic results with mismatched pagination or unbounded output", () => {
    const base = {
      type: "elements_result",
      commandId: "capture",
      operation: "snapshot",
      status: "ok",
      tabId: 7,
      url: "https://example.com/",
      snapshot: {
        id: "snapshot-1",
        generation: 3,
        capturedAt: "2026-08-03T00:00:00.000Z",
        scope: "document",
        view: "all",
        coverage: "partial",
      },
      elements: [],
      page: { returned: 1, available: 1, hasMore: false },
    };
    expect(EventSchema.safeParse(base).success).toBe(false);
    expect(
      EventSchema.safeParse({
        ...base,
        elements: Array.from({ length: 201 }, () => ({
          role: "button",
          category: "interactive",
          depth: 0,
          visibility: "viewport",
          actions: ["inspect"],
        })),
        page: { returned: 201, available: 201, hasMore: false },
      }).success,
    ).toBe(false);
  });

  it("round-trips an action_result with simulated:true", () => {
    const ev = { type: "action_result", commandId: "c1", ok: true, simulated: true };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("parses an action_result without simulated (optional)", () => {
    const ev = { type: "action_result", commandId: "c1", ok: true };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("rejects a malformed event", () => {
    expect(safeParseEvent({ type: "action_result" }).success).toBe(false);
  });

  it("round-trips a tabs_result", () => {
    const ev = {
      type: "tabs_result",
      commandId: "c1",
      tabs: [{ tabId: 1, url: "https://x/", title: "X", active: true }],
    };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("rejects a tabs_result missing tabs", () => {
    expect(safeParseEvent({ type: "tabs_result", commandId: "c1" }).success).toBe(false);
  });

  it("requires a protocol-v3 hello to expose exactly one owned tab", () => {
    const hello = {
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      capabilities: [...PROTOCOL_CAPABILITIES],
      browser: "Chrome/125",
      extVersion: "0.1.0",
      attachmentId: "attachment-1",
      tabs: [
        { tabId: 1, url: "about:blank", title: "", active: false },
        { tabId: 2, url: "about:blank", title: "", active: false },
      ],
    };
    expect(EventSchema.safeParse(hello).success).toBe(false);
  });

  it("represents an idle attended protocol-v3 connection without a tab", () => {
    const hello = {
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      capabilities: [...ATTENDED_PROTOCOL_CAPABILITIES],
      browser: "Chrome/125",
      extVersion: "0.2.0",
      attachmentId: null,
      tabs: [],
    };
    expect(EventSchema.parse(hello)).toEqual(hello);
  });

  it("allows a provisional owned-window record without tab metadata", () => {
    const frame = {
      type: "heartbeat",
      deviceId: "00000000-0000-4000-8000-000000000001",
      browserEpoch: "browser-epoch-1",
      assignments: [],
      ownedWindows: [{
        sessionId: "session-1",
        leaseId: "lease-1",
        leaseEpoch: 1,
        browserEpoch: "browser-epoch-1",
        tabId: null,
        windowId: 3,
      }],
    };
    expect(DeviceControlClientFrameSchema.parse(frame)).toEqual(frame);
  });

  it("keeps a bounded multi-tab protocol-1 hello parseable during rollout", () => {
    const hello = {
      type: "hello",
      browser: "Chrome/124",
      extVersion: "0.0.3",
      tabs: [
        { tabId: 1, url: "https://one.example/", title: "One", active: true },
        { tabId: 2, url: "https://two.example/", title: "Two", active: false },
      ],
    };
    expect(EventSchema.parse(hello)).toEqual(hello);
  });

  it("round-trips a dialog event with a defaultPrompt", () => {
    const ev = {
      type: "dialog",
      dialogId: "dialog-1",
      occurredAt: "2026-07-26T00:00:00.000Z",
      tabId: 7,
      dialogType: "prompt",
      message: "Enter your name",
      url: "https://example.com/",
      defaultPrompt: "guest",
      disposition: "dismiss",
    };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("round-trips a dialog event without a defaultPrompt (optional)", () => {
    const ev = {
      type: "dialog",
      dialogId: "dialog-2",
      occurredAt: "2026-07-26T00:00:00.000Z",
      tabId: 7,
      dialogType: "beforeunload",
      message: "",
      url: "https://example.com/",
      disposition: "accept",
    };
    expect(EventSchema.parse(ev)).toEqual(ev);
  });

  it("rejects a dialog with an unknown dialogType", () => {
    expect(
      safeParseEvent({
        type: "dialog",
        tabId: 1,
        dialogType: "notification",
        message: "hi",
        url: "https://x/",
        disposition: "accept",
      }).success,
    ).toBe(false);
  });

  it("rejects a dialog with an invalid disposition", () => {
    expect(
      safeParseEvent({
        type: "dialog",
        tabId: 1,
        dialogType: "alert",
        message: "hi",
        url: "https://x/",
        disposition: "ignore",
      }).success,
    ).toBe(false);
  });
});

describe("DialogRecordSchema", () => {
  it("is the dialog Event payload minus its `type`, pinned to the event member", () => {
    const record = {
      dialogId: "dialog-3",
      occurredAt: "2026-07-26T00:00:00.000Z",
      tabId: 2,
      dialogType: "confirm",
      message: "Sure?",
      url: "https://x/",
      disposition: "dismiss",
    };
    // Parses standalone (the DO-state record / connector validator shape)...
    expect(DialogRecordSchema.parse(record)).toEqual(record);
    // ...and adding the discriminator yields a valid dialog Event, so the record
    // and the wire event cannot drift apart (they share one definition).
    expect(EventSchema.parse({ type: "dialog", ...record })).toEqual({
      type: "dialog",
      ...record,
    });
  });
});

describe("A11yNodeSchema", () => {
  it("parses a nested (recursive) tree", () => {
    const tree = {
      ref: "1",
      role: "main",
      children: [{ ref: "2", role: "button", name: "Go" }],
    };
    expect(A11yNodeSchema.parse(tree)).toEqual(tree);
  });
});

describe("safe command frames", () => {
  const deadlineAt = "2026-07-26T00:00:25.000Z";

  it("parses prepare/ready/grant/result with explicit attempts and fences", () => {
    const prepare = {
      type: "write_prepare",
      attemptId: "attempt-1",
      deadlineAt,
      leaseId: "lease-1",
      leaseEpoch: 1,
      browserEpoch: "browser-1",
      commandId: "command-1",
      commandType: "click",
      requestFingerprint: "a".repeat(64),
    };
    expect(SessionServerFrameSchema.parse(prepare)).toEqual(prepare);

    const ready = {
      type: "write_ready",
      attemptId: "attempt-1",
      deadlineAt,
      leaseId: "lease-1",
      leaseEpoch: 1,
      browserEpoch: "browser-1",
      commandId: "command-1",
      requestFingerprint: "a".repeat(64),
    };
    expect(SessionClientFrameSchema.parse(ready)).toEqual(ready);

    const result = {
      type: "command_result",
      attemptId: "attempt-1",
      commandId: "command-1",
      leaseId: "lease-1",
      leaseEpoch: 1,
      browserEpoch: "browser-1",
      event: { type: "action_result", commandId: "command-1", ok: true },
    };
    expect(SessionClientFrameSchema.parse(result)).toEqual(result);
  });

  it("rejects a grant carrying a read and a result with a mismatched command ID", () => {
    expect(
      SessionServerFrameSchema.safeParse({
        type: "write_grant",
        attemptId: "attempt-1",
        deadlineAt,
        command: { type: "get_tabs", commandId: "command-1" },
      }).success,
    ).toBe(false);
    expect(
      SessionClientFrameSchema.safeParse({
        type: "command_result",
        attemptId: "attempt-1",
        commandId: "command-1",
        event: { type: "action_result", commandId: "different", ok: true },
      }).success,
    ).toBe(false);
    expect(
      SessionClientFrameSchema.safeParse({
        type: "command_result",
        attemptId: "attempt-1",
        commandId: "command-1",
        event: { type: "pong" },
      }).success,
    ).toBe(false);
  });
});

describe("device control frames", () => {
  const acknowledgement = {
    type: "closed_ack",
    sessionId: "session-1",
    leaseId: "lease-1",
    leaseEpoch: 2,
    browserEpoch: "browser-1",
  } as const;

  it("parses an exact closure acknowledgement", () => {
    expect(DeviceControlServerFrameSchema.parse(acknowledgement)).toEqual(
      acknowledgement,
    );
  });

  it.each([
    { ...acknowledgement, sessionId: undefined },
    { ...acknowledgement, leaseEpoch: -1 },
    { ...acknowledgement, extra: true },
  ])("rejects a malformed closure acknowledgement", (frame) => {
    expect(DeviceControlServerFrameSchema.safeParse(frame).success).toBe(false);
  });
});
