import {
  ELEMENTS_RESULT_MAX_BYTES,
  MAX_ELEMENT_DESCRIPTORS,
  MAX_SEMANTIC_NODES,
  PAGE_REQUEST_BODY_MAX_BYTES,
  PageRequestBodySchema,
  hasPageRequestMethodOverride,
  isWriteCommand,
  resolvePageRequestUrl,
  utf8ByteLength,
  type ActionFailureReason,
  type ElementAction,
  type ElementDescriptor,
  type ElementsFailureReason,
  type ElementsResult,
  type Event,
  type PageRequestCommand,
  type PageRequestWritePolicy,
} from "@understudy/protocol";
import type { Protocol } from "devtools-protocol";
import { errorMessage } from "../events";
import { a11yRefPrefix, buildA11ySnapshot } from "./a11y";
import { parseKeys } from "./keymap";
import { PAGE_REQUEST_FUNCTION } from "./page-request";
import {
  FOCUSED_ELEMENT_EXPRESSION,
  ONSCREEN_ELEMENT_PROBE,
  PAGE_SECURITY_EXPRESSION,
  PAYMENT_PROBE_RULES,
  PAYMENT_TARGET_PROBE,
  isCardField,
  isOrderPlacementControl,
  isPaymentProviderFrame,
  isSecurityCheck,
  type PaymentProbeMode,
  type PaymentProbeResult,
} from "./payment-guard";
import {
  buildSemanticCache,
  deltaDescriptors,
  findDescriptors,
  inspectDescriptors,
  snapshotDescriptors,
} from "./semantic/cache";
import {
  captureSemanticPage,
  SemanticCaptureError,
} from "./semantic/capture";
import {
  allowlistedDomMetadata,
} from "./semantic/dom";
import {
  decodeAxNode,
  normalizePageString,
} from "./semantic/normalize";
import type {
  DebuggerFrameSession,
  FrameTopologyEntry,
  RefRecord,
  SemanticCache,
  SemanticFingerprint,
} from "./semantic/types";
import { backendIdentityKey } from "./semantic/types";

type WaitFor = "load" | "idle" | "ms";

// A hung/wedged page must still resolve to a reportable action_result instead
// of leaving a peer's pending-map stuck forever.
const SEND_TIMEOUT_MS = 15000;
const LOAD_TIMEOUT_MS = 15000;
const IDLE_QUIET_MS = 500;
// The backend coordinator abandons commands at 30s. One budget covers the
// entire identity/capture/persist/identity bracket so its sequential CDP calls
// cannot each consume their independent 15s send timeout.
const SNAPSHOT_DEADLINE_MS = 25_000;
const CURSOR_TTL_MS = 10 * 60 * 1_000;
const MAX_ACTIVE_CURSORS = 16;
const PAGE_REQUEST_TIMEOUT_MS = 12_000;
const AUTOMATION_WORLD = "understudy";
const ORIGIN_DATA_STORAGE_TYPES = "cookies,local_storage,indexeddb,cache_storage";
const NAVIGATION_KEYS = new Set(["Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

interface ElementCursor {
  token: string;
  snapshotId: string;
  generation: number;
  elements: readonly ElementDescriptor[];
  offset: number;
  pageSize: number;
  expiresAt: number;
}

interface PreparedClick {
  viewport: Protocol.Page.VisualViewport;
  viewportPoint: { x: number; y: number };
  documentPoint: { x: number; y: number };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function quadCenter(quad: Protocol.DOM.Quad): { x: number; y: number } {
  if (quad.length < 8) {
    throw new Error(`Unexpected box-model quad of length ${quad.length}`);
  }
  const x = ((quad[0] ?? 0) + (quad[2] ?? 0) + (quad[4] ?? 0) + (quad[6] ?? 0)) / 4;
  const y = ((quad[1] ?? 0) + (quad[3] ?? 0) + (quad[5] ?? 0) + (quad[7] ?? 0)) / 4;
  return { x, y };
}

function quadBounds(
  quad: Protocol.DOM.Quad,
): { x: number; y: number; width: number; height: number } | undefined {
  if (quad.length < 8) return undefined;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  if (
    xs.some((value) => value === undefined || !Number.isFinite(value)) ||
    ys.some((value) => value === undefined || !Number.isFinite(value))
  ) {
    return undefined;
  }
  const x = Math.min(...(xs as number[]));
  const y = Math.min(...(ys as number[]));
  return {
    x,
    y,
    width: Math.max(...(xs as number[])) - x,
    height: Math.max(...(ys as number[])) - y,
  };
}

function sameFingerprintField<K extends keyof SemanticFingerprint>(
  expected: SemanticFingerprint,
  actual: SemanticFingerprint,
  field: K,
): boolean {
  if (
    (field === "tagName" || field === "inputType") &&
    !expected.domMetadataKnown
  ) {
    return true;
  }
  return expected[field] === actual[field];
}

function fingerprintMatches(
  expected: SemanticFingerprint,
  actual: SemanticFingerprint,
  action: ElementAction,
): boolean {
  const fields: Record<ElementAction, ReadonlyArray<keyof SemanticFingerprint>> = {
    click: [
      "role",
      "name",
      "description",
      "tagName",
      "inputType",
      "hidden",
      "disabled",
      "checked",
      "selected",
      "expanded",
      "pressed",
    ],
    type: [
      "role",
      "name",
      "description",
      "tagName",
      "inputType",
      "hidden",
      "disabled",
      "readonly",
      "editable",
    ],
    key: ["role", "name", "hidden", "disabled", "focusable"],
    scroll: ["hidden", "scrollable"],
    inspect: [
      "role",
      "name",
      "description",
      "tagName",
      "inputType",
      "hidden",
      "disabled",
      "readonly",
      "editable",
      "checked",
      "selected",
      "expanded",
      "pressed",
      "focusable",
      "scrollable",
    ],
  };
  return fields[action].every((field) => sameFingerprintField(expected, actual, field));
}

// One session per attached tab, one CDP channel. Every executor runs through
// `run`/`enqueue`, which chains onto `queue` so commands stay FIFO even if the
// peer pipelines several at once — interleaved multi-step executors (e.g.
// focus-then-insertText) would otherwise corrupt each other on a shared channel.
export class CdpSession {
  enabled = false;
  generation = 0;
  private refs: Map<string, RefRecord> = new Map();
  private refRecordsByBackendIdentity = new Map<string, readonly RefRecord[]>();
  currentUrl = "";
  mainFrameId = "";
  readonly frameSessions = new Map<string, DebuggerFrameSession>();

  replaceRefMap(value: Map<string, RefRecord>): void {
    this.refs = new Map(
      [...value].map(([ref, record]) => [
        ref,
        Object.freeze({
          ...record,
          actions: new Set(record.actions),
          fingerprint: Object.freeze({ ...record.fingerprint }),
        }),
      ]),
    );
    const indexed = new Map<string, RefRecord[]>();
    for (const record of this.refs.values()) {
      const key = backendIdentityKey(record.debuggerSessionId, record.backendNodeId);
      const records = indexed.get(key) ?? [];
      records.push(record);
      indexed.set(key, records);
    }
    this.refRecordsByBackendIdentity = indexed;
  }

  get refCount(): number {
    return this.refs.size;
  }

  private loadInFlight = false;
  private readonly loadWaiters = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  // Chained (not fire-and-forget) so concurrent bumpGeneration() calls persist
  // in order instead of racing to overwrite browser.storage.session.
  private genPersistChain: Promise<unknown> = Promise.resolve();
  private allowedOrigins: Set<string> | null = null;
  private pageRequestWrites: PageRequestWritePolicy = [];
  private userAgentOverride: string | null = null;
  private semanticCache: SemanticCache | null = null;
  private deltaBaseline: SemanticCache | null = null;
  private readonly cursors = new Map<string, ElementCursor>();
  private readonly frameParents = new Map<string, string | undefined>();

  private constructor(
    readonly tabId: number,
    private refScopeId: string,
  ) {}

  static async create(
    tabId: number,
    refScopeId: string = crypto.randomUUID(),
  ): Promise<CdpSession> {
    const session = new CdpSession(tabId, refScopeId);
    await session.loadGeneration();
    return session;
  }

  private static genKey(tabId: number): string {
    return `understudy:cdp:gen:${tabId}`;
  }

  private async loadGeneration(): Promise<void> {
    const key = CdpSession.genKey(this.tabId);
    const stored = await browser.storage.session.get(key);
    const value = stored[key];
    this.generation = typeof value === "number" ? value : 0;
  }

  bumpGeneration(preserveDeltaBaseline = false): Promise<number> {
    this.deltaBaseline = preserveDeltaBaseline
      ? (this.semanticCache ?? this.deltaBaseline)
      : null;
    this.generation += 1;
    this.replaceRefMap(new Map());
    this.semanticCache = null;
    this.cursors.clear();
    const value = this.generation;
    const write = this.genPersistChain.then(() =>
      browser.storage.session.set({ [CdpSession.genKey(this.tabId)]: value }),
    );
    this.genPersistChain = write.then(
      () => undefined,
      () => undefined,
    );
    return write.then(() => value);
  }

  async send<R>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = SEND_TIMEOUT_MS,
    debuggerSessionId?: string,
  ): Promise<R> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      const raw: unknown = await Promise.race([
        browser.debugger.sendCommand(
          {
            tabId: this.tabId,
            ...(debuggerSessionId === undefined ? {} : { sessionId: debuggerSessionId }),
          },
          method,
          params,
        ),
        timeout,
      ]);
      return raw as R;
    } finally {
      clearTimeout(timer);
    }
  }

  private sendInSession<R>(
    method: string,
    params: Record<string, unknown> | undefined,
    debuggerSessionId?: string,
    timeoutMs = SEND_TIMEOUT_MS,
  ): Promise<R> {
    return this.send<R>(method, params, timeoutMs, debuggerSessionId);
  }

  async attach(): Promise<void> {
    await browser.debugger.attach({ tabId: this.tabId }, "1.3");
  }

  async detach(): Promise<void> {
    this.enabled = false;
    if (this.allowedOrigins !== null) this.allowedOrigins = new Set();
    this.pageRequestWrites = [];
    this.userAgentOverride = null;
    this.frameSessions.clear();
    this.frameParents.clear();
    this.semanticCache = null;
    this.deltaBaseline = null;
    this.cursors.clear();
    this.replaceRefMap(new Map());
    await browser.debugger.detach({ tabId: this.tabId });
  }

  async enableDomains(): Promise<void> {
    if (this.enabled) return;
    await this.send("Accessibility.enable");
    await this.send("DOM.enable");
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    const identity = await this.mainFrameIdentity();
    this.mainFrameId = identity.frameId;
    this.currentUrl = identity.url;
    await this.refreshFrameTopology();
    await this.configureAutoAttach(undefined, false);
    this.enabled = true;
  }

  async enableUnattendedContainment(
    allowedOrigins: readonly string[],
    pageRequestWrites: PageRequestWritePolicy = [],
  ): Promise<void> {
    this.allowedOrigins = new Set(allowedOrigins);
    this.pageRequestWrites = pageRequestWrites;
    await this.send("Fetch.enable", {
      patterns: [
        {
          urlPattern: "*",
          resourceType: "Document",
          requestStage: "Request",
        },
      ],
    });
    await this.configureAutoAttach(undefined, true);
  }

  async enableUserAgentSuffix(suffix: string): Promise<void> {
    this.userAgentOverride = `${navigator.userAgent}${suffix}`;
    await this.send("Emulation.setUserAgentOverride", { userAgent: this.userAgentOverride });
    for (const frame of this.frameSessions.values()) {
      if (frame.sessionId !== undefined) {
        await this.sendInSession(
          "Emulation.setUserAgentOverride",
          { userAgent: this.userAgentOverride },
          frame.sessionId,
        );
      }
    }
  }

  private configureAutoAttach(
    debuggerSessionId: string | undefined,
    unattended: boolean,
  ): Promise<unknown> {
    return this.sendInSession(
      "Target.setAutoAttach",
      {
        autoAttach: true,
        waitForDebuggerOnStart: unattended,
        flatten: true,
        filter: unattended
          ? [
              { type: "page", exclude: false },
              { type: "iframe", exclude: false },
            ]
          : [{ type: "iframe", exclude: false }],
      },
      debuggerSessionId,
    );
  }

  async handleAttachedTarget(
    sourceSessionId: string | undefined,
    params: unknown,
    unattended: boolean,
  ): Promise<void> {
    const event = params as {
      sessionId?: unknown;
      targetInfo?: { targetId?: unknown; type?: unknown };
    };
    const childSessionId = event.sessionId;
    const targetId = event.targetInfo?.targetId;
    const targetType = event.targetInfo?.type;
    if (typeof childSessionId !== "string" || typeof targetId !== "string") return;
    if (targetType === "page") {
      if (unattended) {
        await this.sendInSession(
          "Target.closeTarget",
          { targetId },
          sourceSessionId,
        );
      }
      return;
    }
    if (targetType !== "iframe") return;

    const tracked: DebuggerFrameSession = {
      sessionId: childSessionId,
      targetId,
      frameId: targetId,
      ...(sourceSessionId === undefined ? {} : { parentSessionId: sourceSessionId }),
      targetType: "iframe",
      ready: false,
    };
    this.frameSessions.set(targetId, tracked);
    try {
      await Promise.all([
        this.sendInSession("Accessibility.enable", undefined, childSessionId),
        this.sendInSession("DOM.enable", undefined, childSessionId),
        this.sendInSession("Page.enable", undefined, childSessionId),
        this.sendInSession("Runtime.enable", undefined, childSessionId),
      ]);
      await this.configureAutoAttach(childSessionId, unattended);
      if (this.userAgentOverride !== null) {
        await this.sendInSession(
          "Emulation.setUserAgentOverride",
          { userAgent: this.userAgentOverride },
          childSessionId,
        );
      }
      await this.sendInSession(
        "Runtime.runIfWaitingForDebugger",
        undefined,
        childSessionId,
      ).catch(() => {});
      const identity = await this.frameIdentity(childSessionId);
      if (identity.frameId !== targetId) {
        this.frameSessions.delete(targetId);
        tracked.frameId = identity.frameId;
        this.frameSessions.set(identity.frameId, tracked);
      }
      tracked.url = identity.url;
      tracked.ready = true;
    } catch {
      this.frameSessions.delete(tracked.frameId);
      await this.bumpGeneration();
    }
  }

  handleDetachedTarget(params: unknown): boolean {
    const sessionId = (params as { sessionId?: unknown })?.sessionId;
    if (typeof sessionId !== "string") return false;
    const detachedSessions = new Set([sessionId]);
    let removed = false;
    let found = true;
    while (found) {
      found = false;
      for (const [frameId, tracked] of this.frameSessions) {
        if (
          !detachedSessions.has(tracked.sessionId ?? "") &&
          !detachedSessions.has(tracked.parentSessionId ?? "")
        ) {
          continue;
        }
        if (tracked.sessionId !== undefined) detachedSessions.add(tracked.sessionId);
        this.frameSessions.delete(frameId);
        this.frameParents.delete(frameId);
        removed = true;
        found = true;
      }
    }
    return removed;
  }

  hasMeaningfulAccessibilityUpdate(
    params: unknown,
    debuggerSessionId?: string,
  ): boolean {
    const nodes = (params as { nodes?: unknown })?.nodes;
    if (!Array.isArray(nodes)) return false;
    for (const candidate of nodes) {
      const node = candidate as Protocol.Accessibility.AXNode;
      const backendNodeId = node.backendDOMNodeId;
      const axIdentity =
        backendNodeId === undefined && node.frameId !== undefined
          ? `ax:${debuggerSessionId ?? "root"}:${node.frameId}:${node.nodeId}`
          : undefined;
      const cached =
        backendNodeId === undefined
          ? this.semanticCache?.byIdentity.get(axIdentity ?? "")
          : this.semanticCache?.byBackendIdentity.get(
              backendIdentityKey(debuggerSessionId, backendNodeId),
            );
      const records =
        backendNodeId === undefined
          ? []
          : (this.refRecordsByBackendIdentity.get(
              backendIdentityKey(debuggerSessionId, backendNodeId),
            ) ?? []);
      const expectedFingerprints = [
        ...(cached === undefined ? [] : [cached.fingerprint]),
        ...records.map((record) => record.fingerprint),
      ];
      const decoded = decodeAxNode(node, {
        role: cached?.descriptor.role ?? expectedFingerprints[0]?.role,
        editable: cached?.fingerprint.editable ?? expectedFingerprints[0]?.editable,
      });
      for (const expected of expectedFingerprints) {
        if (
          (node.role !== undefined &&
            expected.role !== (decoded.role ?? "unknown")) ||
          (node.name !== undefined &&
            expected.name !== decoded.name) ||
          (node.description !== undefined &&
            expected.description !== decoded.description)
        ) {
          return true;
        }
        const fingerprintUpdates = {
          hidden: decoded.hidden,
          disabled: decoded.states?.disabled,
          readonly: decoded.states?.readonly,
          checked: decoded.states?.checked,
          selected: decoded.states?.selected,
          expanded: decoded.states?.expanded,
          pressed: decoded.states?.pressed,
        };
        for (const [property, actual] of Object.entries(fingerprintUpdates)) {
          if (!decoded.presentProperties.has(property)) continue;
          if (expected[property as keyof typeof fingerprintUpdates] !== actual) return true;
        }
      }
      if (cached !== undefined && node.properties !== undefined) {
        for (const [property, field] of [
          ["required", "required"],
          ["invalid", "invalid"],
          ["level", "level"],
          ["modal", "modal"],
          ["hasPopup", "hasPopup"],
        ] as const) {
          if (!decoded.presentProperties.has(property)) continue;
          if (cached.descriptor.states?.[field] !== decoded.states?.[field]) return true;
        }
        const hasRangeUpdate =
          node.value !== undefined ||
          ["valuemin", "valuemax", "valuenow", "valuetext"].some((property) =>
            decoded.presentProperties.has(property),
          );
        if (
          hasRangeUpdate &&
          JSON.stringify(cached.descriptor.range) !==
          JSON.stringify(decoded.range)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  async handleFetchRequestPaused(params: unknown): Promise<void> {
    const event = params as {
      requestId?: unknown;
      request?: { url?: unknown };
      frameId?: unknown;
      resourceType?: unknown;
    };
    if (typeof event.requestId !== "string") return;
    const isMainDocument =
      event.resourceType === "Document" &&
      typeof event.frameId === "string" &&
      event.frameId === this.mainFrameId;
    const url = event.request?.url;
    if (
      isMainDocument &&
      (typeof url !== "string" || !this.isAllowedTopLevelUrl(url))
    ) {
      await this.send("Fetch.failRequest", {
        requestId: event.requestId,
        errorReason: "BlockedByClient",
      });
      await this.bumpGeneration();
      return;
    }
    await this.send("Fetch.continueRequest", { requestId: event.requestId });
  }

  isAllowedTopLevelUrl(value: string): boolean {
    if (value === "about:blank") return true;
    if (this.allowedOrigins === null) return true;
    try {
      return this.allowedOrigins.has(new URL(value).origin);
    } catch {
      return false;
    }
  }

  async reconcile(): Promise<void> {
    this.enabled = false;
    await this.enableDomains();
    await this.bumpGeneration();
  }

  // Generation-namespaced refs (see driver/a11y.ts) make staleness detectable:
  // a ref from a prior snapshot generation fails the prefix check below.
  resolveRef(ref: string): RefRecord | null {
    const prefix = a11yRefPrefix({
      scopeId: this.refScopeId,
      generation: this.generation,
    });
    if (!ref.startsWith(prefix)) return null;
    const record = this.refs.get(ref);
    return record?.generation === this.generation ? record : null;
  }

  invalidateRefsForSessionChange(nextScopeId: string = crypto.randomUUID()): Promise<void> {
    return this.enqueue(async () => {
      this.refScopeId = nextScopeId;
      // Scope rotation + the synchronous generation increment/refMap clear are
      // the security boundary. A stuck storage.session write must not prevent
      // the WebSocket session barrier from connecting its replacement peer.
      void this.bumpGeneration().catch(() => {});
    });
  }

  markLoadStarted(): void {
    this.loadInFlight = true;
  }

  notifyLoadEventFired(): void {
    this.loadInFlight = false;
    const waiters = [...this.loadWaiters];
    this.loadWaiters.clear();
    for (const wake of waiters) wake();
  }

  private waitForLoad(timeoutMs: number): Promise<void> {
    if (!this.loadInFlight) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const wake = (): void => {
        clearTimeout(timer);
        this.loadWaiters.delete(wake);
        resolve();
      };
      timer = setTimeout(() => {
        this.loadInFlight = false;
        wake();
      }, timeoutMs);
      this.loadWaiters.add(wake);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private run(
    commandId: string,
    body: () => Promise<Event>,
    deadlineAt?: number,
    semanticOperation?: ElementsResult["operation"],
  ): Promise<Event> {
    let started = false;
    let expiredInQueue = false;
    const timeoutEvent = (): Event =>
      semanticOperation === undefined
        ? this.actionFailure(commandId, "timeout", true, true)
        : this.semanticFailure(commandId, semanticOperation, "capture_failed");
    const execution = this.enqueue<Event>(async () => {
      if (
        expiredInQueue ||
        (deadlineAt !== undefined && Date.now() >= deadlineAt)
      ) {
        return timeoutEvent();
      }
      started = true;
      try {
        return await body();
      } catch {
        return semanticOperation === undefined
          ? this.actionFailure(commandId, "action_failed", false, true)
          : this.semanticFailure(commandId, semanticOperation, "capture_failed");
      }
    });
    if (deadlineAt === undefined) return execution;

    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      expiredInQueue = true;
      void execution.catch(() => {});
      return Promise.resolve(timeoutEvent());
    }
    return new Promise<Event>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!started) {
          expiredInQueue = true;
          resolve(timeoutEvent());
        }
      }, remainingMs);
      void execution.then(
        (event) => {
          clearTimeout(timer);
          resolve(event);
        },
        (cause: unknown) => {
          clearTimeout(timer);
          reject(cause);
        },
      );
    });
  }

  private actionSuccess(
    commandId: string,
    refsStale: boolean,
    refreshRecommended: boolean,
    url?: string,
  ): Event {
    return {
      type: "action_result",
      commandId,
      ok: true,
      generation: this.generation,
      refsStale,
      refreshRecommended,
      ...(url === undefined ? {} : { url }),
    };
  }

  private actionFailure(
    commandId: string,
    reason: ActionFailureReason,
    refsStale: boolean,
    refreshRecommended: boolean,
  ): Event {
    return {
      type: "action_result",
      commandId,
      ok: false,
      reason,
      generation: this.generation,
      refsStale,
      refreshRecommended,
    };
  }

  private async optional<T>(action: Promise<T>): Promise<T | undefined> {
    try {
      return await action;
    } catch {
      return undefined;
    }
  }

  private async mainFrameIdentity(deadlineAt?: number): Promise<{
    frameId: string;
    loaderId: string;
    url: string;
  }> {
    return this.frameIdentity(undefined, deadlineAt);
  }

  private async frameIdentity(
    debuggerSessionId?: string,
    deadlineAt?: number,
  ): Promise<{
    frameId: string;
    loaderId: string;
    url: string;
  }> {
    const read = (): Promise<Protocol.Page.GetFrameTreeResponse> =>
      this.sendInSession("Page.getFrameTree", undefined, debuggerSessionId);
    const { frameTree } =
      deadlineAt === undefined
        ? await read()
        : await this.withSnapshotDeadline(deadlineAt, read);
    const frame = frameTree.frame;
    return {
      frameId: frame.id,
      loaderId: frame.loaderId,
      url: `${frame.url}${frame.urlFragment ?? ""}`,
    };
  }

  private async refreshFrameTopology(deadlineAt?: number): Promise<FrameTopologyEntry[]> {
    const read = (): Promise<Protocol.Page.GetFrameTreeResponse> =>
      this.send("Page.getFrameTree");
    const { frameTree } =
      deadlineAt === undefined
        ? await read()
        : await this.withSnapshotDeadline(deadlineAt, read);
    const prior = new Map(this.frameSessions);
    const next = new Map<string, DebuggerFrameSession>();
    const topology: FrameTopologyEntry[] = [];
    let order = 0;
    const visit = (
      tree: Protocol.Page.FrameTree,
      parentFrameId: string | undefined,
    ): void => {
      const existing = prior.get(tree.frame.id);
      const debuggerSessionId = existing?.sessionId;
      next.set(tree.frame.id, {
        ...(debuggerSessionId === undefined ? {} : { sessionId: debuggerSessionId }),
        targetId: existing?.targetId ?? tree.frame.id,
        frameId: tree.frame.id,
        ...(existing?.parentSessionId === undefined
          ? {}
          : { parentSessionId: existing.parentSessionId }),
        targetType: parentFrameId === undefined ? "page" : "iframe",
        ready: existing?.ready ?? debuggerSessionId === undefined,
        url: tree.frame.url,
      });
      this.frameParents.set(tree.frame.id, parentFrameId);
      topology.push({
        frameId: tree.frame.id,
        ...(parentFrameId === undefined ? {} : { parentFrameId }),
        ...(debuggerSessionId === undefined ? {} : { debuggerSessionId }),
        order: order++,
      });
      for (const child of tree.childFrames ?? []) visit(child, tree.frame.id);
    };
    visit(frameTree, undefined);
    for (const [frameId, tracked] of prior) {
      if (next.has(frameId) || !tracked.ready) continue;
      next.set(frameId, tracked);
      topology.push({
        frameId,
        ...(this.frameParents.get(frameId) === undefined
          ? {}
          : { parentFrameId: this.frameParents.get(frameId) }),
        ...(tracked.sessionId === undefined ? {} : { debuggerSessionId: tracked.sessionId }),
        order: order++,
      });
    }
    this.frameSessions.clear();
    for (const [frameId, tracked] of next) this.frameSessions.set(frameId, tracked);
    return topology;
  }

  private invalidateIncompleteSnapshot(generation: number): void {
    this.replaceRefMap(new Map());
    if (this.generation !== generation) return;
    // bumpGeneration mutates the security boundary synchronously. Persistence
    // remains best-effort and must not extend an already-expired snapshot past
    // the coordinator's response deadline.
    void this.bumpGeneration().catch(() => {});
  }

  private async withSnapshotDeadline<T>(
    deadlineAt: number,
    start: () => Promise<T>,
  ): Promise<T> {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`snapshot timed out after ${SNAPSHOT_DEADLINE_MS}ms`);
    }
    const operation = start();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`snapshot timed out after ${SNAPSHOT_DEADLINE_MS}ms`));
      }, remainingMs);
    });
    try {
      // Promise.race installs rejection handlers on both inputs, so a browser
      // API promise that rejects after the aggregate deadline is still handled.
      return await Promise.race([operation, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Binds a snapshot artifact to one stable main document. CDP events can run
   * while a queued command awaits a response, so main-frame identity reads
   * bracket the capture and the generation catches same-document DOM changes.
   * A changed page invalidates the prior ref map and yields no snapshot result
   * for a consumer to trust.
   */
  private async captureStableSnapshot<T>(
    deadlineAt: number,
    capture: () => Promise<T>,
    mintGeneration = false,
  ): Promise<{ captured: T; generation: number; url: string }> {
    const baselineGeneration = this.generation;
    try {
      const before = await this.mainFrameIdentity(deadlineAt);
      const captured = await this.withSnapshotDeadline(deadlineAt, capture);
      let generation = baselineGeneration;
      if (mintGeneration) {
        if (this.generation !== baselineGeneration) {
          throw new Error("page changed during snapshot");
        }
        generation = await this.withSnapshotDeadline(deadlineAt, () =>
          this.bumpGeneration(),
        );
      }
      const after = await this.mainFrameIdentity(deadlineAt);
      if (
        this.generation !== generation ||
        after.frameId !== before.frameId ||
        after.loaderId !== before.loaderId ||
        after.url !== before.url
      ) {
        throw new Error("page changed during snapshot");
      }
      this.mainFrameId = after.frameId;
      this.currentUrl = after.url;
      return { captured, generation, url: after.url };
    } catch (cause) {
      this.invalidateIncompleteSnapshot(baselineGeneration);
      throw cause;
    }
  }

  private async prepareClick(
    backendNodeId: number,
    debuggerSessionId?: string,
  ): Promise<PreparedClick> {
    await this.optional(
      this.sendInSession(
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId },
        debuggerSessionId,
      ),
    );
    const { model } = await this.sendInSession<Protocol.DOM.GetBoxModelResponse>(
      "DOM.getBoxModel",
      { backendNodeId },
      debuggerSessionId,
    );
    const center = quadCenter(model.content);
    const { cssVisualViewport: viewport } = await this.sendInSession<Protocol.Page.GetLayoutMetricsResponse>(
      "Page.getLayoutMetrics", undefined, debuggerSessionId,
    );
    // CDP hit-tests integer document coordinates but dispatches input relative to the viewport.
    const documentPoint = {
      x: Math.round(center.x + viewport.pageX),
      y: Math.round(center.y + viewport.pageY),
    };
    const viewportPoint = {
      x: documentPoint.x - viewport.pageX,
      y: documentPoint.y - viewport.pageY,
    };
    await this.sendInSession(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", ...viewportPoint },
      debuggerSessionId,
    );
    return { viewport, viewportPoint, documentPoint };
  }

  private async dispatchPreparedClick(
    point: { x: number; y: number },
    debuggerSessionId?: string,
  ): Promise<void> {
    const { x, y } = point;
    await this.sendInSession("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    }, debuggerSessionId);
    await this.sendInSession("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    }, debuggerSessionId);
  }

  private focus(
    backendNodeId: number,
    debuggerSessionId?: string,
  ): Promise<void> {
    return this.sendInSession("DOM.focus", { backendNodeId }, debuggerSessionId);
  }

  private async dispatchKey(
    parsed: ReturnType<typeof parseKeys>,
    debuggerSessionId?: string,
  ): Promise<void> {
    const base: Record<string, unknown> = {
      modifiers: parsed.modifiers,
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
    };
    const keyDown: Record<string, unknown> = {
      ...base,
      type: parsed.text === undefined ? "rawKeyDown" : "keyDown",
    };
    if (parsed.text !== undefined) {
      keyDown.text = parsed.text;
      keyDown.unmodifiedText = parsed.text;
    }
    await this.sendInSession("Input.dispatchKeyEvent", keyDown, debuggerSessionId);
    await this.sendInSession(
      "Input.dispatchKeyEvent",
      { ...base, type: "keyUp" },
      debuggerSessionId,
    );
  }

  private async automationWorld(frameId: string, debuggerSessionId?: string): Promise<number> {
    const world = await this.sendInSession<Protocol.Page.CreateIsolatedWorldResponse>(
      "Page.createIsolatedWorld",
      { frameId, worldName: AUTOMATION_WORLD },
      debuggerSessionId,
    );
    if (!Number.isInteger(world.executionContextId)) throw new Error("missing automation world");
    return world.executionContextId;
  }

  private async probeInputTarget(
    objectId: string,
    mode: PaymentProbeMode,
    debuggerSessionId?: string,
    requireFocused = false,
    expectedObjectId?: string,
  ): Promise<ActionFailureReason | undefined> {
    const response = await this.sendInSession<Protocol.Runtime.CallFunctionOnResponse>(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: PAYMENT_TARGET_PROBE,
        arguments: [
          { value: PAYMENT_PROBE_RULES }, { value: mode }, { value: requireFocused },
          ...(expectedObjectId === undefined ? [] : [{ objectId: expectedObjectId }]),
        ],
        returnByValue: true,
      },
      debuggerSessionId,
    );
    const result = response.result?.value as PaymentProbeResult | undefined;
    switch (result?.target) {
      case "allowed": return undefined;
      case "payment": return "payment_refused";
      case "security": return "security_check";
      default: return "target_changed";
    }
  }

  private releaseObject(objectId: string, debuggerSessionId?: string): void {
    void this.sendInSession("Runtime.releaseObject", { objectId }, debuggerSessionId).catch(() => {});
  }

  private async resolveAutomationNode(
    backendNodeId: number,
    contextId: number,
    debuggerSessionId?: string,
  ): Promise<string | undefined> {
    const { object } = await this.sendInSession<Protocol.DOM.ResolveNodeResponse>(
      "DOM.resolveNode",
      { backendNodeId, executionContextId: contextId },
      debuggerSessionId,
    );
    return object?.objectId;
  }

  private async clickPointFailure(
    record: RefRecord,
    point: PreparedClick,
  ): Promise<ActionFailureReason | undefined> {
    try {
      const hit = await this.sendInSession<Protocol.DOM.GetNodeForLocationResponse>(
        "DOM.getNodeForLocation",
        point.documentPoint,
        record.debuggerSessionId,
      );
      if (!hit.frameId || !hit.backendNodeId) return "target_changed";
      const sameFrame = hit.frameId === record.frameId;
      const sessionId = sameFrame ? record.debuggerSessionId : this.frameSessions.get(hit.frameId)?.sessionId;
      const contextId = await this.automationWorld(hit.frameId, sessionId);
      const objectId = await this.resolveAutomationNode(hit.backendNodeId, contextId, sessionId);
      if (objectId === undefined) return "target_changed";
      let expectedObjectId: string | undefined;
      try {
        if (sameFrame && hit.backendNodeId !== record.backendNodeId) {
          expectedObjectId = await this.resolveAutomationNode(record.backendNodeId, contextId, sessionId);
          if (expectedObjectId === undefined) return "target_changed";
        }
        const failure = await this.probeInputTarget(objectId, "activate", sessionId, false, expectedObjectId);
        if (failure === "payment_refused") return failure;
        if (!sameFrame || record.generation !== this.generation) return "target_changed";
        if (expectedObjectId !== undefined) {
          const { result } = await this.sendInSession<Protocol.Runtime.CallFunctionOnResponse>(
            "Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: `function () {
                switch (this.localName) {
                  case "iframe": case "frame": case "embed": return this.src;
                  case "object": return this.data;
                  default: return null;
                }
              }`,
              returnByValue: true,
            }, sessionId,
          );
          const src = result?.value;
          if (src !== null) {
            return typeof src === "string" && isPaymentProviderFrame(src) ? "payment_refused" : "target_changed";
          }
        }
        if (failure !== undefined) return failure;
        const { cssVisualViewport: viewport } = await this.sendInSession<Protocol.Page.GetLayoutMetricsResponse>(
          "Page.getLayoutMetrics", undefined, sessionId,
        );
        if (record.generation !== this.generation ||
          viewport.pageX !== point.viewport.pageX || viewport.pageY !== point.viewport.pageY ||
          point.viewport.scale !== 1 || viewport.scale !== 1 || viewport.zoom !== point.viewport.zoom) {
          return "target_changed";
        }
        return undefined;
      } finally {
        this.releaseObject(objectId, sessionId);
        if (expectedObjectId !== undefined) this.releaseObject(expectedObjectId, sessionId);
      }
    } catch {
      return "target_changed";
    }
  }

  private async inputRefFailure(
    record: RefRecord,
    action: "click" | "key" | "type",
    mode: PaymentProbeMode,
    requireFocused = false,
  ): Promise<ActionFailureReason | undefined> {
    const validation = await this.validateRef(record, action, false, requireFocused);
    if (!validation.ok) return validation.reason;
    const element = validation.descriptor;
    const frame = this.frameSessions.get(record.frameId);
    if (isCardField(element) ||
      (mode !== "type" && isOrderPlacementControl(element, record.actions.has("click"))) ||
      (frame?.targetType === "iframe" && frame.url !== undefined && isPaymentProviderFrame(frame.url))) {
      return "payment_refused";
    }
    const contextId = await this.automationWorld(record.frameId, record.debuggerSessionId);
    const objectId = await this.resolveAutomationNode(record.backendNodeId, contextId, record.debuggerSessionId);
    if (objectId === undefined) return "target_changed";
    try {
      const failure = await this.probeInputTarget(
        objectId,
        mode,
        record.debuggerSessionId,
        requireFocused,
      );
      if (record.generation !== this.generation) return "target_changed";
      return failure;
    } finally {
      this.releaseObject(objectId, record.debuggerSessionId);
    }
  }

  private async focusedInput(
    mode: PaymentProbeMode,
  ): Promise<{ failure?: ActionFailureReason; sessionId?: string }> {
    let frameId = this.mainFrameId;
    let sessionId: string | undefined;
    const generation = this.generation;
    const visited = new Set<string>();
    if (frameId === "" && mode === "type") return {};
    while (frameId !== "" && !visited.has(frameId)) {
      visited.add(frameId);
      const contextId = await this.automationWorld(frameId, sessionId);
      const result = await this.sendInSession<Protocol.Runtime.EvaluateResponse>(
        "Runtime.evaluate",
        { contextId, expression: FOCUSED_ELEMENT_EXPRESSION },
        sessionId,
      );
      if (result.exceptionDetails !== undefined || result.result === undefined) {
        return { failure: "target_changed" };
      }
      const objectId = result.result?.objectId;
      if (objectId === undefined) {
        if (generation === this.generation && frameId === this.mainFrameId) {
          if (await this.documentSecurityState(contextId) === "security") return { failure: "security_check" };
          if (generation === this.generation && mode === "type") return {};
        }
        break;
      }
      let frameOwner: string | undefined;
      try {
        const { node } = await this.sendInSession<Protocol.DOM.DescribeNodeResponse>(
          "DOM.describeNode",
          { objectId, depth: 0, pierce: true },
          sessionId,
        );
        if (node.localName === "iframe" || node.localName === "frame") {
          frameOwner = node.frameId;
        } else {
          if (node.shadowRoots?.some((root) => root.shadowRootType === "closed")) break;
          const [partial, failure] = await Promise.all([
            this.sendInSession<Protocol.Accessibility.GetPartialAXTreeResponse>(
              "Accessibility.getPartialAXTree",
              { backendNodeId: node.backendNodeId, fetchRelatives: false },
              sessionId,
            ),
            this.probeInputTarget(objectId, mode, sessionId, true),
          ]);
          if (generation !== this.generation) return { failure: "target_changed" };
          const ax = partial.nodes.find((entry) => entry.backendDOMNodeId === node.backendNodeId);
          if (ax !== undefined) {
            const decoded = decodeAxNode(ax);
            if (isCardField(decoded) || (mode !== "type" && isOrderPlacementControl(decoded))) {
              return { failure: "payment_refused" };
            }
          }
          return { failure, sessionId };
        }
      } finally {
        this.releaseObject(objectId, sessionId);
      }
      if (frameOwner === undefined) break;
      await this.refreshFrameTopology();
      const frame = this.frameSessions.get(frameOwner);
      if (frame?.url !== undefined && isPaymentProviderFrame(frame.url)) {
        return { failure: "payment_refused" };
      }
      if (frame?.ready !== true) break;
      frameId = frameOwner;
      sessionId = frame.sessionId;
    }
    return { failure: "target_changed" };
  }

  snapshotA11y(commandId: string): Promise<Event> {
    const deadlineAt = Date.now() + SNAPSHOT_DEADLINE_MS;
    return this.run(
      commandId,
      async () => {
        const { captured, generation, url } = await this.captureStableSnapshot(
          deadlineAt,
          () =>
            this.send<Protocol.Accessibility.GetFullAXTreeResponse>(
              "Accessibility.getFullAXTree",
            ),
          true,
        );
        const securityCheck = await this.hasSecurityCheck(deadlineAt);
        if (this.generation !== generation) {
          return this.actionFailure(commandId, "page_changed", true, true);
        }
        if (securityCheck) {
          return this.actionFailure(commandId, "security_check", true, false);
        }
        const { tree, refMap } = buildA11ySnapshot(captured.nodes, {
          scopeId: this.refScopeId,
          generation,
        });
        const nodesByBackend = new Map(
          captured.nodes
            .filter((node) => node.backendDOMNodeId !== undefined)
            .map((node) => [node.backendDOMNodeId!, node]),
        );
        this.replaceRefMap(
          new Map(
            [...refMap].map(([ref, backendNodeId]) => {
              const ax = nodesByBackend.get(backendNodeId);
              const role = normalizePageString(ax?.role?.value) ?? "unknown";
              const name = normalizePageString(ax?.name?.value);
              const description = normalizePageString(ax?.description?.value);
              const actions = new Set<ElementAction>(["inspect"]);
              if (
                [
                  "button",
                  "link",
                  "checkbox",
                  "radio",
                  "switch",
                  "menuitem",
                  "tab",
                ].includes(role)
              ) {
                actions.add("click");
                actions.add("key");
              }
              if (["textbox", "searchbox", "combobox"].includes(role)) {
                actions.add("type");
                actions.add("key");
              }
              const fingerprint: SemanticFingerprint = {
                role,
                ...(name === undefined ? {} : { name }),
                ...(description === undefined ? {} : { description }),
                domMetadataKnown: false,
                hidden: false,
                disabled: false,
                readonly: false,
                editable: actions.has("type"),
                focusable: actions.has("key"),
                scrollable: false,
              };
              return [
                ref,
                {
                  backendNodeId,
                  frameId: this.mainFrameId,
                  generation,
                  actions,
                  fingerprint,
                  identity: `be:root:${this.mainFrameId}:${backendNodeId}`,
                } satisfies RefRecord,
              ];
            }),
          ),
        );
        return { type: "snapshot_result", commandId, tree, tabId: this.tabId, url };
      },
      deadlineAt,
    );
  }

  private semanticFailure(
    commandId: string,
    operation: ElementsResult["operation"],
    reason: ElementsFailureReason,
  ): ElementsResult {
    const retryable = new Set<ElementsFailureReason>([
      "capture_failed",
      "page_changed",
      "stale_ref",
      "target_changed",
      "frame_changed",
      "snapshot_expired",
      "cursor_expired",
    ]).has(reason);
    return {
      type: "elements_result",
      commandId,
      operation,
      status: "error",
      reason,
      retryable,
    };
  }

  private async documentSecurityState(
    contextId: number,
    sessionId?: string,
  ): Promise<"security" | "passive" | "clear"> {
    const result = await this.sendInSession<Protocol.Runtime.EvaluateResponse>(
      "Runtime.evaluate",
      { contextId, expression: PAGE_SECURITY_EXPRESSION, returnByValue: true },
      sessionId,
    );
    const value = result.result?.value;
    return value === "security" || value === "passive" ? value : "clear";
  }

  private async elementIsOnscreen(
    backendNodeId: number,
    contextId: number,
    sessionId?: string,
  ): Promise<boolean> {
    const objectId = await this.resolveAutomationNode(backendNodeId, contextId, sessionId);
    if (objectId === undefined) return false;
    try {
      const result = await this.sendInSession<Protocol.Runtime.CallFunctionOnResponse>(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration: ONSCREEN_ELEMENT_PROBE, returnByValue: true },
        sessionId,
      );
      return result.result?.value === true;
    } finally {
      this.releaseObject(objectId, sessionId);
    }
  }

  private async frameIsOnscreen(frameId: string): Promise<boolean> {
    const visited = new Set<string>();
    while (frameId !== this.mainFrameId && !visited.has(frameId)) {
      visited.add(frameId);
      const parentSessionId = this.frameSessions.get(frameId)?.parentSessionId;
      const parentId = this.frameParents.get(frameId) ??
        (parentSessionId === undefined ? this.mainFrameId :
          [...this.frameSessions.values()].find((entry) => entry.sessionId === parentSessionId)?.frameId);
      if (!parentId) return false;
      const sessionId = this.frameSessions.get(parentId)?.sessionId;
      const [owner, contextId] = await Promise.all([
        this.sendInSession<Protocol.DOM.GetFrameOwnerResponse>("DOM.getFrameOwner", { frameId }, sessionId),
        this.automationWorld(parentId, sessionId),
      ]);
      if (!await this.elementIsOnscreen(owner.backendNodeId, contextId, sessionId)) return false;
      frameId = parentId;
    }
    return frameId === this.mainFrameId;
  }

  private hasSecurityCheck(deadlineAt: number, cache?: SemanticCache): Promise<boolean> {
    return this.withSnapshotDeadline(deadlineAt, async () => {
      const nodes = cache?.nodes ?? [];
      const cardContext = nodes.some(({ descriptor }) => isCardField(descriptor));
      const candidates = nodes.filter(({ descriptor, backendNodeId }) =>
        backendNodeId !== undefined && descriptor.visibility !== "hidden" &&
        descriptor.visibility !== "offscreen" && isSecurityCheck(descriptor, cardContext),
      );
      const check = (frameId: string, sessionId?: string): Promise<boolean | undefined> =>
        this.optional((async () => {
          const contextId = await this.automationWorld(frameId, sessionId);
          const signal = await this.documentSecurityState(contextId, sessionId);
          if (signal === "passive") return false;
          if (signal === "security") return this.frameIsOnscreen(frameId);
          for (const node of candidates) {
            if (node.frameId === frameId && node.backendNodeId !== undefined &&
              await this.elementIsOnscreen(node.backendNodeId, contextId, sessionId)) {
              return this.frameIsOnscreen(frameId);
            }
          }
          return false;
        })());
      if (await check(this.mainFrameId)) return true;
      const frames = [...this.frameSessions.values()].filter((frame) =>
        frame.frameId !== this.mainFrameId && frame.ready,
      );
      const nestedChecks = await Promise.all(frames.map((frame) => check(frame.frameId, frame.sessionId)));
      return nestedChecks.some((signal) => signal === true);
    });
  }

  private topologyKey(frames: readonly FrameTopologyEntry[]): string {
    return frames
      .map(
        (frame) =>
          `${frame.debuggerSessionId ?? "root"}:${frame.frameId}:${frame.parentFrameId ?? "-"}`,
      )
      .join("|");
  }

  private async captureFreshSemantic(
    scope: "viewport" | "document",
    view: "interactive" | "content" | "all",
    deadlineAt: number,
  ): Promise<{ cache: SemanticCache; previous: SemanticCache | null }> {
    const previous = this.semanticCache ?? this.deltaBaseline;
    const { captured, generation } = await this.captureStableSnapshot(
      deadlineAt,
      async () => {
        const identity = await this.mainFrameIdentity(deadlineAt);
        const frames = await this.refreshFrameTopology(deadlineAt);
        return captureSemanticPage({
          send: <R>(method: string, params: Record<string, unknown> | undefined, sessionId?: string) =>
            this.withSnapshotDeadline(deadlineAt, () =>
              this.sendInSession<R>(method, params, sessionId),
            ),
          frames,
          mainFrameId: identity.frameId,
          loaderId: identity.loaderId,
          url: identity.url,
        });
      },
      true,
    );
    const afterFrames = await this.refreshFrameTopology(deadlineAt);
    if (this.topologyKey(afterFrames) !== captured.topologyKey) {
      this.invalidateIncompleteSnapshot(generation);
      throw new SemanticCaptureError("page_changed");
    }
    const snapshot = {
      id: crypto.randomUUID(),
      generation,
      capturedAt: captured.capturedAt,
      scope,
      view,
      coverage: captured.coverage,
    } as const;
    const built = buildSemanticCache(
      captured,
      snapshot,
      a11yRefPrefix({ scopeId: this.refScopeId, generation }),
    );
    this.semanticCache = built.cache;
    this.deltaBaseline = built.cache;
    this.replaceRefMap(built.refMap);
    return { cache: built.cache, previous };
  }

  private randomCursorToken(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  private installCursor(cursor: ElementCursor): void {
    while (this.cursors.size >= MAX_ACTIVE_CURSORS) {
      const oldest = this.cursors.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cursors.delete(oldest);
    }
    this.cursors.set(cursor.token, cursor);
  }

  private elementsPage(
    commandId: string,
    operation: ElementsResult["operation"],
    cache: SemanticCache,
    allElements: readonly ElementDescriptor[],
    pageSize: number,
    offset = 0,
    cursor?: ElementCursor,
    delta?: Extract<ElementsResult, { status: "ok" }>["delta"],
  ): ElementsResult {
    const available = Math.min(allElements.length, MAX_SEMANTIC_NODES);
    const boundedElements = allElements.slice(0, available);
    let returned = boundedElements.slice(
      offset,
      Math.min(offset + pageSize, offset + MAX_ELEMENT_DESCRIPTORS),
    );
    let token = cursor?.token;
    if (offset + returned.length < available && token === undefined) {
      token = this.randomCursorToken();
    }
    const build = (): ElementsResult => {
      const hasMore = offset + returned.length < available;
      return {
        type: "elements_result",
        commandId,
        operation,
        status: "ok",
        tabId: this.tabId,
        url: cache.url,
        snapshot: cache.snapshot,
        elements: returned,
        page: {
          returned: returned.length,
          available,
          hasMore,
          ...(hasMore && token !== undefined ? { cursor: token } : {}),
        },
        ...(delta === undefined ? {} : { delta }),
      };
    };
    let result = build();
    while (
      returned.length > 0 &&
      utf8ByteLength(JSON.stringify(result)) > ELEMENTS_RESULT_MAX_BYTES
    ) {
      returned = returned.slice(0, -1);
      result = build();
    }
    if (utf8ByteLength(JSON.stringify(result)) > ELEMENTS_RESULT_MAX_BYTES) {
      return this.semanticFailure(commandId, operation, "page_too_large");
    }

    const nextOffset = offset + returned.length;
    if (result.status === "ok" && result.page.hasMore && token !== undefined) {
      const nextCursor: ElementCursor = {
        token,
        snapshotId: cache.snapshot.id,
        generation: cache.snapshot.generation,
        elements: boundedElements,
        offset: nextOffset,
        pageSize,
        expiresAt: cursor?.expiresAt ?? Date.now() + CURSOR_TTL_MS,
      };
      if (cursor === undefined) this.installCursor(nextCursor);
      else this.cursors.set(token, nextCursor);
    } else if (token !== undefined) {
      this.cursors.delete(token);
    }
    return result;
  }

  captureElements(
    commandId: string,
    scope: "viewport" | "document",
    view: "interactive" | "content" | "all",
    limit: number,
    changesOnly: boolean,
  ): Promise<Event> {
    const deadlineAt = Date.now() + SNAPSHOT_DEADLINE_MS;
    return this.run(
      commandId,
      async () => {
        try {
          const { cache, previous } = await this.captureFreshSemantic(
            scope,
            view,
            deadlineAt,
          );
          const securityCheck = await this.hasSecurityCheck(deadlineAt, cache);
          if (cache.snapshot.generation !== this.generation) throw new SemanticCaptureError("page_changed");
          if (securityCheck) {
            return this.semanticFailure(commandId, "snapshot", "security_check");
          }
          if (
            changesOnly &&
            previous !== null &&
            previous.loaderId === cache.loaderId &&
            previous.url === cache.url &&
            previous.topologyKey === cache.topologyKey
          ) {
            const delta = deltaDescriptors(previous, cache);
            return this.elementsPage(
              commandId,
              "snapshot",
              cache,
              delta.elements,
              limit,
              0,
              undefined,
              {
                requested: true,
                applied: true,
                added: delta.added,
                changed: delta.changed,
                removed: delta.removed,
              },
            );
          }
          return this.elementsPage(
            commandId,
            "snapshot",
            cache,
            snapshotDescriptors(cache, scope, view),
            limit,
            0,
            undefined,
            changesOnly
              ? {
                  requested: true,
                  applied: false,
                  added: 0,
                  changed: 0,
                  removed: 0,
                }
              : undefined,
          );
        } catch (cause) {
          const reason =
            cause instanceof SemanticCaptureError
              ? cause.reason
              : errorMessage(cause).includes("page changed")
                ? "page_changed"
                : "capture_failed";
          return this.semanticFailure(commandId, "snapshot", reason);
        }
      },
      deadlineAt,
      "snapshot",
    );
  }

  findElements(
    commandId: string,
    query: string,
    roles: readonly string[],
    match: "contains" | "exact",
    includeHidden: boolean,
    limit: number,
  ): Promise<Event> {
    const deadlineAt = Date.now() + SNAPSHOT_DEADLINE_MS;
    return this.run(
      commandId,
      async () => {
        try {
          const existing = this.semanticCache;
          const cache =
            existing ??
            (await this.captureFreshSemantic("document", "all", deadlineAt)).cache;
          const securityCheck = await this.hasSecurityCheck(deadlineAt, existing === null ? cache : undefined);
          if (cache.snapshot.generation !== this.generation) throw new SemanticCaptureError("page_changed");
          if (securityCheck) {
            return this.semanticFailure(commandId, "find", "security_check");
          }
          return this.elementsPage(
            commandId,
            "find",
            cache,
            findDescriptors(cache, { query, roles, match, includeHidden }),
            limit,
          );
        } catch (cause) {
          const reason =
            cause instanceof SemanticCaptureError
              ? cause.reason
              : errorMessage(cause).includes("page changed")
                ? "page_changed"
                : "capture_failed";
          return this.semanticFailure(commandId, "find", reason);
        }
      },
      deadlineAt,
      "find",
    );
  }

  inspectElements(
    commandId: string,
    ref: string,
    depth: number,
    limit: number,
    includeBounds: boolean,
  ): Promise<Event> {
    return this.run(
      commandId,
      async () => {
        const cache = this.semanticCache;
        if (cache === null) {
          return this.semanticFailure(commandId, "inspect", "snapshot_expired");
        }
        const record = this.resolveRef(ref);
        if (record === null) {
          return this.semanticFailure(commandId, "inspect", "stale_ref");
        }
        const validation = await this.validateRef(record, "inspect", includeBounds);
        if (!validation.ok) {
          return this.semanticFailure(commandId, "inspect", validation.reason);
        }
        const target = cache.byIdentity.get(record.identity);
        if (target === undefined) {
          return this.semanticFailure(commandId, "inspect", "stale_ref");
        }
        return this.elementsPage(
          commandId,
          "inspect",
          cache,
          inspectDescriptors(cache, target, {
            depth,
            includeBounds,
            targetOverride: validation.descriptor,
            omitTargetFields: validation.omitFields,
          }),
          limit,
        );
      },
      undefined,
      "inspect",
    );
  }

  continueElements(commandId: string, token: string): Promise<Event> {
    return this.run(
      commandId,
      async () => {
        if (!/^[0-9a-f]{32}$/.test(token)) {
          return this.semanticFailure(commandId, "next", "invalid_cursor");
        }
        const cache = this.semanticCache;
        if (cache === null) {
          return this.semanticFailure(commandId, "next", "snapshot_expired");
        }
        const cursor = this.cursors.get(token);
        if (cursor === undefined || cursor.expiresAt <= Date.now()) {
          this.cursors.delete(token);
          return this.semanticFailure(commandId, "next", "cursor_expired");
        }
        if (
          cache.snapshot.id !== cursor.snapshotId ||
          cache.snapshot.generation !== cursor.generation
        ) {
          this.cursors.delete(token);
          return this.semanticFailure(commandId, "next", "cursor_expired");
        }
        return this.elementsPage(
          commandId,
          "next",
          cache,
          cursor.elements,
          cursor.pageSize,
          cursor.offset,
          cursor,
        );
      },
      undefined,
      "next",
    );
  }

  private async validateRef(
    record: RefRecord,
    action: ElementAction,
    includeBounds = false,
    requireFocused = false,
  ): Promise<
    | {
        ok: true;
        descriptor: Partial<ElementDescriptor>;
        omitFields: Array<
          "name" | "description" | "states" | "form" | "range" | "bounds"
        >;
      }
    | { ok: false; reason: "target_changed" | "frame_changed" }
  > {
    const currentFailure = (): "target_changed" | "frame_changed" | undefined => {
      if (record.generation !== this.generation || !record.actions.has(action)) {
        return "target_changed";
      }
      const tracked = this.frameSessions.get(record.frameId);
      if (
        tracked === undefined ||
        (record.debuggerSessionId !== undefined &&
          (tracked.sessionId !== record.debuggerSessionId || tracked.ready !== true))
      ) {
        return "frame_changed";
      }
      return undefined;
    };
    const beforeFailure = currentFailure();
    if (beforeFailure !== undefined) return { ok: false, reason: beforeFailure };

    try {
      const [partial, described] = await Promise.all([
        this.sendInSession<Protocol.Accessibility.GetPartialAXTreeResponse>(
          "Accessibility.getPartialAXTree",
          { backendNodeId: record.backendNodeId, fetchRelatives: false },
          record.debuggerSessionId,
        ),
        this.sendInSession<Protocol.DOM.DescribeNodeResponse>(
          "DOM.describeNode",
          { backendNodeId: record.backendNodeId, depth: 0 },
          record.debuggerSessionId,
        ),
      ]);
      const ax =
        partial.nodes.find(
          (node) => node.backendDOMNodeId === record.backendNodeId,
        ) ?? partial.nodes[0];
      if (ax === undefined || ax.ignored) {
        return { ok: false, reason: "target_changed" };
      }
      const dom = allowlistedDomMetadata(described.node);
      const decoded = decodeAxNode(ax);
      const role = decoded.role ?? "unknown";
      const states = decoded.states;
      const actual: SemanticFingerprint = {
        role,
        ...(decoded.name === undefined ? {} : { name: decoded.name }),
        ...(decoded.description === undefined
          ? {}
          : { description: decoded.description }),
        ...(dom.tagName === undefined ? {} : { tagName: dom.tagName }),
        ...(dom.inputType === undefined ? {} : { inputType: dom.inputType }),
        domMetadataKnown: true,
        hidden: decoded.hidden === true,
        disabled: states?.disabled === true,
        readonly: states?.readonly === true,
        editable: decoded.editable,
        ...(states?.checked === undefined ? {} : { checked: states.checked }),
        ...(states?.selected === undefined ? {} : { selected: states.selected }),
        ...(states?.expanded === undefined ? {} : { expanded: states.expanded }),
        ...(states?.pressed === undefined ? {} : { pressed: states.pressed }),
        focusable: decoded.focusable === true,
        scrollable:
          dom.scrollable ||
          decoded.scrollable === true ||
          role === "scrollbar",
      };
      if (!fingerprintMatches(record.fingerprint, actual, action)) {
        return { ok: false, reason: "target_changed" };
      }
      if (
        actual.hidden ||
        ((action === "click" || action === "type" || action === "key") &&
          actual.disabled) ||
        (action === "type" && (actual.readonly || !actual.editable)) ||
        (action === "scroll" && !actual.scrollable)
      ) {
        return { ok: false, reason: "target_changed" };
      }
      if (requireFocused && states?.focused !== true) {
        return { ok: false, reason: "target_changed" };
      }

      const range = decoded.range;
      let bounds: ElementDescriptor["bounds"];
      if (
        includeBounds &&
        record.frameId === this.mainFrameId &&
        record.debuggerSessionId === undefined
      ) {
        const model = await this.sendInSession<Protocol.DOM.GetBoxModelResponse>(
          "DOM.getBoxModel",
          { backendNodeId: record.backendNodeId },
          record.debuggerSessionId,
        ).catch(() => undefined);
        bounds = model === undefined ? undefined : quadBounds(model.model.content);
      }
      const descriptor: Partial<ElementDescriptor> = {
        role: actual.role,
        ...(actual.name === undefined ? {} : { name: actual.name }),
        ...(actual.description === undefined
          ? {}
          : { description: actual.description }),
        ...(states === undefined ? {} : { states }),
        ...(range === undefined ? {} : { range }),
        ...(dom.inputType === undefined &&
        dom.placeholder === undefined &&
        dom.autocomplete === undefined
          ? {}
          : {
              form: {
                ...(dom.inputType === undefined ? {} : { inputType: dom.inputType }),
                ...(dom.placeholder === undefined
                  ? {}
                  : { placeholder: dom.placeholder }),
                ...(dom.autocomplete === undefined
                  ? {}
                  : { autocomplete: dom.autocomplete }),
              },
            }),
        ...(actual.hidden ? { visibility: "hidden" } : {}),
        ...(bounds === undefined ? {} : { bounds }),
      };
      const omitFields: Array<
        "name" | "description" | "states" | "form" | "range" | "bounds"
      > = [];
      if (actual.name === undefined) omitFields.push("name");
      if (actual.description === undefined) omitFields.push("description");
      if (states === undefined) omitFields.push("states");
      if (range === undefined) omitFields.push("range");
      if (
        dom.inputType === undefined &&
        dom.placeholder === undefined &&
        dom.autocomplete === undefined
      ) {
        omitFields.push("form");
      }
      if (includeBounds && bounds === undefined) omitFields.push("bounds");
      const afterFailure = currentFailure();
      if (afterFailure !== undefined) return { ok: false, reason: afterFailure };
      return { ok: true, descriptor, omitFields };
    } catch {
      const tracked = this.frameSessions.get(record.frameId);
      return record.debuggerSessionId !== undefined &&
        tracked?.sessionId !== record.debuggerSessionId
        ? { ok: false, reason: "frame_changed" }
        : { ok: false, reason: "target_changed" };
    }
  }

  // Pure ref-map lookup: MUST NOT snapshot or bump the generation. This is
  // the dry-run probe's truth source; taking a snapshot here would invalidate
  // the very ref being checked (and every other outstanding ref). Runs through
  // the FIFO queue so it observes any generation bump already in flight.
  resolveRefCheck(commandId: string, ref: string): Promise<Event> {
    return this.run(commandId, async () => {
      const record = this.resolveRef(ref);
      if (record === null) {
        return this.actionFailure(commandId, "stale_ref", true, true);
      }
      const validation = await this.validateRef(record, "inspect");
      if (!validation.ok) {
        return this.actionFailure(commandId, validation.reason, true, true);
      }
      return this.actionSuccess(commandId, false, false);
    });
  }

  screenshot(commandId: string): Promise<Event> {
    const deadlineAt = Date.now() + SNAPSHOT_DEADLINE_MS;
    return this.run(
      commandId,
      async () => {
        const { captured, url } = await this.captureStableSnapshot(deadlineAt, () =>
          this.send<Protocol.Page.CaptureScreenshotResponse>(
            "Page.captureScreenshot",
            {
              format: "png",
            },
          ),
        );
        return {
          type: "screenshot_result",
          commandId,
          mime: "image/png",
          b64: captured.data,
          tabId: this.tabId,
          url,
        };
      },
      deadlineAt,
    );
  }

  click(commandId: string, ref: string): Promise<Event> {
    return this.run(commandId, async () => {
      const record = this.resolveRef(ref);
      if (record === null) {
        return this.actionFailure(commandId, "stale_ref", true, true);
      }
      const failure = await this.inputRefFailure(record, "click", "activate");
      if (failure !== undefined) {
        return this.actionFailure(commandId, failure, true, true);
      }
      const point = await this.prepareClick(
        record.backendNodeId,
        record.debuggerSessionId,
      );
      const afterPointerMove = await this.inputRefFailure(record, "click", "activate");
      const failureBeforePress = (await this.clickPointFailure(record, point)) ?? afterPointerMove;
      if (failureBeforePress !== undefined) {
        return this.actionFailure(commandId, failureBeforePress, true, true);
      }
      await this.dispatchPreparedClick(point.viewportPoint, record.debuggerSessionId);
      return this.actionSuccess(commandId, false, true);
    });
  }

  type(commandId: string, ref: string, text: string, submit?: boolean): Promise<Event> {
    return this.run(commandId, async () => {
      const record = this.resolveRef(ref);
      if (record === null) {
        return this.actionFailure(commandId, "stale_ref", true, true);
      }
      const mode = submit === true ? "submit" : "type";
      const failure = await this.inputRefFailure(record, "type", mode);
      if (failure !== undefined) {
        return this.actionFailure(commandId, failure, true, true);
      }
      await this.focus(record.backendNodeId, record.debuggerSessionId);
      const afterFocus = await this.inputRefFailure(record, "type", mode, true);
      if (afterFocus !== undefined) {
        return this.actionFailure(commandId, afterFocus, true, true);
      }
      await this.sendInSession(
        "Input.insertText",
        { text },
        record.debuggerSessionId,
      );
      if (submit === true) {
        const beforeSubmit = await this.inputRefFailure(record, "type", "submit", true);
        if (beforeSubmit !== undefined) {
          const reason = beforeSubmit === "payment_refused" ? "target_changed" : beforeSubmit;
          return this.actionFailure(commandId, reason, true, true);
        }
        await this.dispatchKey(parseKeys("Enter"), record.debuggerSessionId);
      }
      return this.actionSuccess(commandId, false, submit === true);
    });
  }

  key(commandId: string, keys: string, ref?: string): Promise<Event> {
    return this.run(commandId, async () => {
      const parsed = parseKeys(keys);
      if (parsed.modifiers !== 0 && !NAVIGATION_KEYS.has(parsed.key)) {
        return this.actionFailure(commandId, "unsupported", false, false);
      }
      const mode = parsed.key === "Enter" ? "submit" : parsed.key === " " ? "activate" : "type";
      let debuggerSessionId: string | undefined;
      if (ref !== undefined) {
        const record = this.resolveRef(ref);
        if (record === null) {
          return this.actionFailure(commandId, "stale_ref", true, true);
        }
        const failure = await this.inputRefFailure(record, "key", mode);
        if (failure !== undefined) {
          return this.actionFailure(commandId, failure, true, true);
        }
        debuggerSessionId = record.debuggerSessionId;
        await this.sendInSession(
          "DOM.focus",
          { backendNodeId: record.backendNodeId },
          debuggerSessionId,
        );
        const afterFocus = await this.inputRefFailure(record, "key", mode, true);
        if (afterFocus !== undefined) {
          return this.actionFailure(commandId, afterFocus, true, true);
        }
      } else {
        const focused = await this.focusedInput(mode);
        if (focused.failure !== undefined) {
          return this.actionFailure(commandId, focused.failure, true, true);
        }
        debuggerSessionId = focused.sessionId;
      }
      await this.dispatchKey(parsed, debuggerSessionId);
      return this.actionSuccess(commandId, false, parsed.key === "Enter");
    });
  }

  pageRequest(command: PageRequestCommand, executionDeadlineAt = Infinity): Promise<Event> {
    const { commandId, path, query, method = "GET" } = command;
    const write = isWriteCommand(command) ? command : undefined;
    const deadlineAt = Math.min(executionDeadlineAt, Date.now() + PAGE_REQUEST_TIMEOUT_MS);
    return this.run(commandId, async () => {
      const failure = (reason: ActionFailureReason): Event =>
        this.actionFailure(commandId, reason, false, false);
      const postSendFailure = (reason: ActionFailureReason): Event =>
        failure(write === undefined ? reason : "outcome_unknown");
      const allowedOrigins = this.allowedOrigins;
      if (allowedOrigins === null) return failure("navigation_blocked");
      let dispatched = false;
      try {
        const page = await this.mainFrameIdentity(deadlineAt);
        const origin = new URL(page.url).origin;
        const options = { canonicalQuery: write !== undefined };
        const url = resolvePageRequestUrl(origin, path, query, options);
        if (url === null || !allowedOrigins.has(origin)) return failure("navigation_blocked");
        if (write !== undefined && (
          write.origin !== origin || hasPageRequestMethodOverride(write.body) ||
          !this.pageRequestWrites.some((rule) =>
            rule.origin === origin && rule.method === method && rule.path === url.pathname &&
            resolvePageRequestUrl(rule.origin, rule.path, rule.query, options)?.href === url.href,
          )
        )) {
          return failure("navigation_blocked");
        }
        const executionContextId = await this.withSnapshotDeadline(deadlineAt, () =>
          this.automationWorld(page.frameId),
        );
        if (this.allowedOrigins !== allowedOrigins) return failure("navigation_blocked");
        const body = write?.body === undefined ? undefined : JSON.stringify(write.body);
        const response = await this.withSnapshotDeadline(deadlineAt, () => {
          dispatched = true;
          return this.send<Protocol.Runtime.CallFunctionOnResponse>("Runtime.callFunctionOn", {
            executionContextId,
            functionDeclaration: PAGE_REQUEST_FUNCTION,
            arguments: [{ value: {
              origin,
              url: url.href,
              method,
              ...(body === undefined ? {} : { body }),
              deadlineAt,
              maxBytes: PAGE_REQUEST_BODY_MAX_BYTES,
            } }],
            awaitPromise: true,
            returnByValue: true,
          });
        });
        const result = response.result?.value as {
          reason?: "timeout" | "navigation_blocked" | "result_too_large" | "action_failed" | "outcome_unknown";
          status?: number;
          json?: string;
        } | undefined;
        if (result?.reason !== undefined) return failure(result.reason);
        if (result?.status === undefined || typeof result.json !== "string") return postSendFailure("action_failed");
        const parsed = PageRequestBodySchema.safeParse(JSON.parse(result.json));
        if (!parsed.success) return postSendFailure("action_failed");
        return { type: "page_request_result", commandId, status: result.status, body: parsed.data };
      } catch {
        const reason = Date.now() >= deadlineAt ? "timeout" : "action_failed";
        return dispatched ? postSendFailure(reason) : failure(reason);
      }
    }, deadlineAt);
  }

  scroll(commandId: string, dy: number, ref?: string): Promise<Event> {
    return this.run(commandId, async () => {
      if (ref === undefined) {
        const metrics = await this.send<Protocol.Page.GetLayoutMetricsResponse>(
          "Page.getLayoutMetrics",
        );
        const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport;
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: viewport.clientWidth / 2,
          y: viewport.clientHeight / 2,
          deltaX: 0,
          deltaY: dy,
        });
      } else {
        const record = this.resolveRef(ref);
        if (record === null) {
          return this.actionFailure(commandId, "stale_ref", true, true);
        }
        const validation = await this.validateRef(record, "scroll");
        if (!validation.ok) {
          return this.actionFailure(commandId, validation.reason, true, true);
        }
        const { model } = await this.sendInSession<Protocol.DOM.GetBoxModelResponse>(
          "DOM.getBoxModel",
          { backendNodeId: record.backendNodeId },
          record.debuggerSessionId,
        );
        const { x, y } = quadCenter(model.content);
        const beforeDispatch = await this.validateRef(record, "scroll");
        if (!beforeDispatch.ok) {
          return this.actionFailure(commandId, beforeDispatch.reason, true, true);
        }
        await this.sendInSession("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX: 0,
          deltaY: dy,
        }, record.debuggerSessionId);
      }
      return this.actionSuccess(commandId, false, false);
    });
  }

  wait(commandId: string, waitFor: WaitFor, value?: number): Promise<Event> {
    return this.run(commandId, async () => {
      if (waitFor === "ms") {
        await delay(value ?? 0);
      } else if (waitFor === "load") {
        await this.waitForLoad(LOAD_TIMEOUT_MS);
      } else {
        await this.waitForLoad(LOAD_TIMEOUT_MS);
        await delay(IDLE_QUIET_MS);
      }
      return this.actionSuccess(commandId, false, false, this.currentUrl);
    });
  }

  clearOriginData(commandId: string): Promise<Event> {
    return this.run(commandId, async () => {
      const origins = this.allowedOrigins === null ? [] : [...this.allowedOrigins];
      if (origins.length === 0) {
        return this.actionFailure(commandId, "action_failed", false, false);
      }
      let failed = false;
      for (const origin of origins) {
        try {
          await this.send("Storage.clearDataForOrigin", {
            origin,
            storageTypes: ORIGIN_DATA_STORAGE_TYPES,
          });
        } catch {
          failed = true;
        }
      }
      return failed
        ? this.actionFailure(commandId, "action_failed", false, false)
        : this.actionSuccess(commandId, false, false);
    });
  }

  navigate(commandId: string, url: string): Promise<Event> {
    return this.run(commandId, async () => {
      if (!this.isAllowedTopLevelUrl(url)) {
        return this.actionFailure(commandId, "navigation_blocked", true, false);
      }
      await this.bumpGeneration();
      this.markLoadStarted();
      const res = await this.send<Protocol.Page.NavigateResponse>("Page.navigate", { url });
      if (res.errorText !== undefined) {
        this.loadInFlight = false;
        return this.actionFailure(commandId, "action_failed", true, true);
      }
      await this.waitForLoad(LOAD_TIMEOUT_MS);
      return this.actionSuccess(commandId, true, true, this.currentUrl);
    });
  }
}
