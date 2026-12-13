import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import WebSocket, { WebSocketServer } from "ws";
import { validateStoreManifest } from "./store-release.mjs";

class CdpClient {
  static connect(url) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(new CdpClient(socket)));
      socket.once("error", reject);
    });
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result ?? {});
        return;
      }
      if (message.method) this.events.push(message);
    });
  }

  call(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    this.socket.close();
  }
}

const storeExtensionDir = path.resolve(".output/chrome-mv3-store");
const extensionDir = path.resolve(".output/chrome-mv3-e2e");
const storeManifest = JSON.parse(
  await readFile(path.join(storeExtensionDir, "manifest.json"), "utf8"),
);
const manifest = JSON.parse(await readFile(path.join(extensionDir, "manifest.json"), "utf8"));
validateStoreManifest(storeManifest, "0.2.0");
if (manifest.version !== "0.2.0") {
  throw new Error("unexpected extension build version");
}

const chromePath = await findChrome();
const testDir = await mkdtemp(path.join(tmpdir(), "understudy-extension-e2e-"));
const profileDir = path.join(testDir, "chrome-profile");
await generateCertificate(testDir);
const localService = await startLocalService(testDir);
let chromeStderr = "";
const chrome = launchChrome();

function launchChrome() {
  const child = spawn(chromePath, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--ignore-certificate-errors",
    "--allow-insecure-localhost",
    "--disable-extensions-except=" + extensionDir,
    "--load-extension=" + extensionDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    "--user-data-dir=" + profileDir,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], detached: true });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    chromeStderr = (chromeStderr + chunk).slice(-8_000);
  });
  return child;
}

let client;
try {
  const debuggerUrl = await devtoolsUrl(profileDir, chrome);
  client = await CdpClient.connect(debuggerUrl);
  const worker = await attachWorker(client);
  const panel = await attachExtensionPage(client, worker.url);
  await client.call("Runtime.enable", {}, worker.sessionId);

  const loadedManifest = await evaluate(client, worker.sessionId, "chrome.runtime.getManifest()");
  assert(loadedManifest.version === "0.2.0", "loaded extension has wrong version");
  assert(
    JSON.stringify(loadedManifest.externally_connectable?.matches) ===
      JSON.stringify(["https://understudy.proofof.tech/*"]),
    "externally_connectable widened beyond the canonical dashboard origin",
  );

  await panelCommand(
    client,
    panel.sessionId,
    {
      type: "configureProfile",
      serviceOrigin: localService.origin,
      enabled: true,
      deviceId: localService.deviceId,
      deviceCredential: "udt_v2_" + "a".repeat(43),
      originPolicy: [localService.origin],
      policyVersion: 1,
    },
    "state.profileStatus === 'connected'",
  );
  await localService.waitFor(
    (event) => event.kind === "control" && event.frame.type === "device_hello",
  );

  const browser = { client, worker, panel };
  await runCheckoutStop(browser, localService);
  await runSemanticElements(browser, localService);
  process.stdout.write(
    "extension E2E passed: checkout refusal, page requests, bounded semantic discovery, frame/shadow capture, deltas, ref fencing, and worker-eviction recovery\n",
  );
} catch (error) {
  if (chromeStderr.length > 0) process.stderr.write(chromeStderr);
  throw error;
} finally {
  client?.close();
  await stopChrome(chrome);
  await localService.close();
  await removeProfile(testDir);
}

async function generateCertificate(directory) {
  await runProcess("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    path.join(directory, "localhost.key"),
    "-out",
    path.join(directory, "localhost.crt"),
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-days",
    "1",
  ]);
}

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${code}`));
    });
  });
}

async function startLocalService(directory) {
  const events = [];
  const waiters = new Set();
  const sessionSockets = new Map();
  let controlSocket = null;
  let browserEpoch = null;
  let checkoutWrites = 0;
  const deviceId = "00000000-0000-4000-8000-0000000000e2";
  const key = await readFile(path.join(directory, "localhost.key"));
  const cert = await readFile(path.join(directory, "localhost.crt"));
  const server = createServer({ key, cert }, (request, response) => {
    const url = new URL(request.url ?? "/", "https://127.0.0.1");
    if (url.pathname === "/v1/device/connect-ticket" && request.method === "POST") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ticket: "e2e-control-ticket",
        expiresIn: 60,
        websocketPath: "/control",
        allowedOrigins: [service.origin],
        policyVersion: 1,
      }));
      return;
    }
    if (url.pathname === "/semantic") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(semanticPage(service.origin));
      return;
    }
    if (url.pathname === "/semantic-frame") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(semanticFramePage(url.searchParams.get("kind") ?? "same"));
      return;
    }
    if (url.pathname === "/checkout-fixture") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "fixture=present; Secure; HttpOnly; SameSite=Strict",
      });
      response.end(checkoutPage(url.searchParams.get("challenge")));
      return;
    }
    if (url.pathname === "/checkout-fixture-json") {
      if (request.method === "POST") checkoutWrites += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        signedIn: request.headers.cookie?.includes("fixture=present") === true,
        query: url.searchParams.get("search"),
        writes: checkoutWrites,
      }));
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  const wss = new WebSocketServer({ noServer: true });
  const service = {
    origin: "",
    deviceId,
    cursor: () => events.length,
    waitFor,
    async waitForControl() {
      if (controlSocket?.readyState === WebSocket.OPEN) return;
      const after = events.length;
      await waitFor(
        (event) => event.kind === "control" && event.frame.type === "device_hello",
        after,
      );
    },
    sendControl(frame) {
      if (controlSocket?.readyState !== WebSocket.OPEN) {
        throw new Error("control socket is not open");
      }
      controlSocket.send(JSON.stringify(frame));
    },
    sendSession(sessionId, frame) {
      const socket = sessionSockets.get(sessionId);
      if (socket?.readyState !== WebSocket.OPEN) {
        throw new Error(`session socket ${sessionId} is not open`);
      }
      socket.send(JSON.stringify(frame));
    },
    browserEpoch: () => browserEpoch,
    events,
    async close() {
      for (const socket of wss.clients) socket.close();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
  server.on("upgrade", (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (websocket) => {
      const url = new URL(request.url ?? "/", service.origin);
      if (url.pathname === "/control") {
        controlSocket = websocket;
        emit({ kind: "control_open" });
        websocket.on("message", (raw) => {
          const text = raw.toString();
          const frame = JSON.parse(text);
          if (frame.type === "device_hello") browserEpoch = frame.browserEpoch;
          emit({ kind: "control", frame });
          if (frame.type === "closed") {
            websocket.send(JSON.stringify({ type: "closed_ack", ...closureFence(frame) }));
          }
        });
        websocket.on("close", () => {
          if (controlSocket === websocket) controlSocket = null;
          emit({ kind: "control_close" });
        });
        websocket.on("error", () => {});
        return;
      }
      const match = url.pathname.match(/^\/agents\/session\/([^/]+)$/);
      if (match === null) {
        websocket.close(1008, "unknown test socket");
        return;
      }
      const sessionId = decodeURIComponent(match[1]);
      sessionSockets.set(sessionId, websocket);
      emit({ kind: "session_open", sessionId });
      websocket.on("message", (raw) => {
        const text = raw.toString();
        emit({ kind: "session", sessionId, frame: JSON.parse(text) });
      });
      websocket.on("close", () => {
        if (sessionSockets.get(sessionId) === websocket) sessionSockets.delete(sessionId);
        emit({ kind: "session_close", sessionId });
      });
      websocket.on("error", () => {});
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("test server has no port");
  service.origin = `https://127.0.0.1:${address.port}`;
  return service;

  function emit(event) {
    const indexed = { ...event, index: events.length };
    events.push(indexed);
    for (const wake of [...waiters]) wake();
  }

  function waitFor(predicate, after = 0, timeoutMs = 15_000) {
    const existing = events.slice(after).find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    const requestedAt = new Error("wait requested here").stack;
    return new Promise((resolve, reject) => {
      let timer;
      const wake = () => {
        const found = events.slice(after).find(predicate);
        if (found === undefined) return;
        clearTimeout(timer);
        waiters.delete(wake);
        resolve(found);
      };
      timer = setTimeout(() => {
        waiters.delete(wake);
        reject(new Error(
          `local-service event timeout after index ${after}: ${events
            .slice(after)
            .map((event) => `${event.index}:${event.kind}:${JSON.stringify(event.frame ?? "")}`)
            .join(" | ")}\n${requestedAt}`,
        ));
      }, timeoutMs);
      waiters.add(wake);
    });
  }
}

function semanticPage(origin) {
  const port = new URL(origin).port;
  const elements = Array.from(
    { length: 10_000 },
    (_, index) =>
      (index + 1) % 20 === 0
        ? `<button type="button">Fixture button ${index + 1}</button>`
        : `<div aria-hidden="true"></div>`,
  ).join("");
  return `<!doctype html>
    <html><body>
      <main>
        <h1>Semantic element fixture</h1>
        <div id="status" role="status" aria-live="polite">Waiting for update</div>
        <button id="update" type="button">Update semantic status</button>
        <button id="replaceable" type="button">Replaceable target</button>
        <iframe title="Same-process fixture" src="/semantic-frame?kind=same"></iframe>
        <iframe title="Cross-origin fixture" src="https://localhost:${port}/semantic-frame?kind=oopif"></iframe>
        <div id="shadow-host"></div>
        ${elements}
        <button type="button">Late offscreen target</button>
      </main>
      <script>
        document.querySelector("#update").addEventListener("click", () => {
          document.querySelector("#status").textContent = "Semantic status updated";
        });
        document.querySelector("#replaceable").addEventListener("mouseenter", (event) => {
          const replacement = document.createElement("button");
          replacement.type = "button";
          replacement.textContent = "Replacement target";
          event.currentTarget.replaceWith(replacement);
        }, { once: true });
        const root = document.querySelector("#shadow-host").attachShadow({ mode: "open" });
        const shadowButton = document.createElement("button");
        shadowButton.textContent = "Shadow DOM target";
        root.append(shadowButton);
      </script>
    </body></html>`;
}

function semanticFramePage(kind) {
  const name = kind === "oopif" ? "OOPIF frame target" : "Same-process frame target";
  return `<!doctype html><html><body><button type="button">${name}</button></body></html>`;
}

function checkoutPage(challenge) {
  // srcdoc supplies the frame contents locally while src exposes the provider URL to the probe.
  if (challenge === "split") {
    return `<!doctype html><html><body>
      <input maxlength="1"><input maxlength="1"><input maxlength="1">
      <input maxlength="1"><input maxlength="1"><input maxlength="1">
    </body></html>`;
  }
  if (challenge === "prompt") {
    return `<!doctype html><html><body><p>أدخل الرمز</p><input></body></html>`;
  }
  if (challenge === "digits") {
    return `<!doctype html><html><body><div>Enter the 6‑digit code we sent you</div><input></body></html>`;
  }
  if (challenge === "frame") {
    return `<!doctype html><html><body><iframe srcdoc="<h1>Verify you are human</h1>"></iframe></body></html>`;
  }
  if (challenge === "hcaptcha") {
    return `<!doctype html><html><body>
      <iframe src="https://newassets.hcaptcha.com/captcha/fixture/hcaptcha.html#frame=challenge"
        srcdoc="<p>Challenge fixture</p>"></iframe>
    </body></html>`;
  }
  if (challenge === "controls") return `<!doctype html><html><body>
    <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/api2/anchor?size=invisible"
      srcdoc="<p>Passive badge</p>" width="100" height="30"></iframe>
    <iframe style="position:absolute;left:-9999px" src="https://www.google.com/recaptcha/api2/bframe"
      srcdoc="<h1>Verify you are human</h1>"></iframe>
    <iframe style="opacity:0;position:absolute;pointer-events:none" srcdoc="<h1>Verify you are human</h1>"></iframe>
    <a href="#product">Product Cash on delivery available</a>
    <a href="#promo">ادفع على راحتك لمنتج اليوم</a>
    <a href="#badge">خيار ادفع الآن متاح</a>
    <output id="order-hit" aria-label="Order presses: 0">0</output>
    <div style="position:relative;width:max-content">
      <button type="button">Covered button</button>
      <a onclick="return false"
        onmousedown="document.querySelector('#order-hit').setAttribute('aria-label', 'Order presses: 1')"
        style="position:absolute;inset:0">
        <span>Confirm &amp; Pay</span>
      </a>
    </div>
    <div style="position:relative;width:max-content">
      <button type="button">Obscured button</button>
      <div style="position:absolute;inset:0">Ordinary overlay</div>
    </div>
    <button type="button">Button with <span>child content</span></button>
  </body></html>`;
  return `<!doctype html><html><body>
    <form><button id="cash-order" type="submit">Confirm order</button></form>
    <form>
      <label>Billing note <input name="note"></label>
      <label>Card number <input autocomplete="cc-number"></label>
      <label>Enter security code <input></label>
    </form>
    <form>
      <label>Delivery instructions <input name="instructions"></label>
      <input type="image" alt="Place order" width="30" height="20">
    </form>
    <output aria-label="Input events: 0">0</output>
    <script>
      document.querySelector("#cash-order").focus();
      const output = document.querySelector("output");
      for (const name of ["focusin", "mousemove", "mousedown", "click", "keydown", "input"]) {
        document.addEventListener(name, () => {
          output.textContent = Number(output.textContent) + 1;
          output.setAttribute("aria-label", "Input events: " + output.textContent);
        });
      }
    </script>
  </body></html>`;
}

function closureFence(frame) {
  return {
    sessionId: frame.sessionId,
    leaseId: frame.leaseId,
    leaseEpoch: frame.leaseEpoch,
    browserEpoch: frame.browserEpoch,
  };
}

async function provisionScenario(service, label, url, pageRequestWrites) {
  await service.waitForControl();
  const sequence = service.events.filter((event) => event.kind === "session_open").length + 1;
  const scenario = {
    sequence,
    sessionId: `${label}-${sequence}`,
    leaseId: `lease-${label}-${sequence}`,
    leaseEpoch: 1,
    browserEpoch: service.browserEpoch(),
    url,
  };
  if (scenario.browserEpoch === null) {
    throw new Error("device hello did not provide a browser epoch");
  }
  let cursor = service.cursor();
  service.sendControl({
    type: "provision",
    ...closureFence(scenario),
    allowedOrigins: [service.origin],
    ...(pageRequestWrites === undefined ? {} : { pageRequestWrites }),
    policyVersion: 1,
    sessionTicket: `session-ticket-${sequence}`,
  });
  const provisioned = await service.waitFor(
    (event) =>
      event.kind === "control" &&
      event.frame.type === "provisioned" &&
      event.frame.sessionId === scenario.sessionId,
    cursor,
  );
  const hello = await service.waitFor(
    (event) =>
      event.kind === "session" &&
      event.sessionId === scenario.sessionId &&
      event.frame.type === "hello",
    cursor,
  );
  cursor = Math.max(provisioned.index, hello.index) + 1;
  await writeCommand(service, scenario, {
    type: "navigate",
    commandId: `navigate-${sequence}`,
    tabId: hello.frame.tabs[0].tabId,
    url,
  }, cursor);
  await readCommand(service, scenario, {
    type: "wait",
    commandId: `wait-idle-${sequence}`,
    for: "idle",
  });
  return { scenario, tabId: hello.frame.tabs[0].tabId };
}

async function readCommand(service, scenario, command, after = service.cursor()) {
  service.sendSession(scenario.sessionId, {
    type: "command",
    ...commandFence(scenario, `${command.commandId}-attempt`),
    command,
  });
  return service.waitFor(
    (event) =>
      event.kind === "session" &&
      event.sessionId === scenario.sessionId &&
      event.frame.type === "command_result" &&
      event.frame.commandId === command.commandId,
    after,
  );
}

function requireElementsResult(result, operation) {
  const event = result.frame.event;
  assert(
    event.type === "elements_result" && event.operation === operation && event.status === "ok",
    `${operation} did not return a successful semantic result: ${JSON.stringify(event)}`,
  );
  return event;
}

async function runCheckoutStop(browser, service) {
  const path = "/checkout-fixture-json";
  const { scenario } = await provisionScenario(
    service,
    "checkout",
    `${service.origin}/checkout-fixture`,
    [{ origin: service.origin, method: "POST", path }],
  );
  const elements = await captureCheckout();
  const ref = (label, current = elements) => {
    const value = current.find((element) => element.name === label)?.ref;
    assert(typeof value === "string", `checkout fixture did not expose ${label}`);
    return value;
  };
  for (const command of [
    { type: "key", commandId: "checkout-focused", keys: "Enter" },
    { type: "click", commandId: "checkout-cash", ref: ref("Confirm order") },
    { type: "type", commandId: "checkout-card", ref: ref("Card number"), text: "fixture" },
    { type: "type", commandId: "checkout-cvv", ref: ref("Enter security code"), text: "fixture" },
    { type: "type", commandId: "checkout-submit", ref: ref("Billing note"), text: "fixture", submit: true },
  ]) {
    const { frame } = await writeCommand(service, scenario, command, service.cursor());
    assert(frame.event.ok === false && frame.event.reason === "payment_refused", `checkout did not refuse ${command.commandId}`);
  }
  const after = await captureCheckout();
  assert(after.some((element) => element.name === "Input events: 0"), "checkout refusal dispatched an input event");

  const { frame: imageSubmit } = await writeCommand(service, scenario, {
    type: "key", commandId: "checkout-image-submit", keys: "Enter",
    ref: ref("Delivery instructions", await captureCheckout()),
  }, service.cursor());
  assert(imageSubmit.event.reason === "payment_refused", "Enter did not refuse the image submit control");
  const { frame: tab } = await writeCommand(service, scenario, {
    type: "key", commandId: "checkout-tab-to-card", keys: "Tab", ref: ref("Billing note", await captureCheckout()),
  }, service.cursor());
  assert(tab.event.ok === true, "Tab from a regular input did not dispatch");
  const { frame: focusedCard } = await writeCommand(service, scenario, {
    type: "key", commandId: "checkout-focused-card", keys: "Backspace",
  }, service.cursor());
  assert(focusedCard.event.reason === "payment_refused", "Backspace did not refuse the focused card field");

  const { frame: read } = await readCommand(service, scenario, {
    type: "page_request", commandId: "checkout-read", path, query: { search: "a & b" },
  });
  assert(read.event.type === "page_request_result" && read.event.body?.signedIn === true &&
    read.event.body.query === "a & b" && read.event.body.writes === 0, "authenticated checkout JSON read failed");
  const { frame: denied } = await writeCommand(service, scenario, {
    type: "page_request", commandId: "checkout-denied", origin: service.origin, path, method: "DELETE",
  }, service.cursor());
  assert(denied.event.reason === "navigation_blocked", "unlisted checkout request method was accepted");
  const { frame: written } = await writeCommand(service, scenario, {
    type: "page_request", commandId: "checkout-write", origin: service.origin, path, method: "POST", body: { source: "fixture" },
  }, service.cursor());
  assert(written.event.type === "page_request_result" && written.event.body?.writes === 1, "approved checkout request did not run once");

  const { frame: controls } = await writeCommand(service, scenario, {
    type: "navigate", commandId: "checkout-controls", url: `${service.origin}/checkout-fixture?challenge=controls`,
  }, service.cursor());
  assert(controls.event.ok === true, "could not open the checkout control fixture");
  await readCommand(service, scenario, {
    type: "wait", commandId: "checkout-controls-idle", for: "idle",
  });
  for (const [label, reason] of [
    ["Covered button", "payment_refused"],
    ["Obscured button", "target_changed"],
    ["Product Cash on delivery available", undefined],
    ["ادفع على راحتك لمنتج اليوم", undefined],
    ["خيار ادفع الآن متاح", undefined],
    ["Button with child content", undefined],
  ]) {
    const { frame } = await writeCommand(service, scenario, {
      type: "click", commandId: `checkout-hit-${service.cursor()}`, ref: ref(label, await captureCheckout()),
    }, service.cursor());
    assert(frame.event.ok === (reason === undefined) && frame.event.reason === reason,
      `unexpected click result for ${label}: ${JSON.stringify(frame.event)}`);
  }
  assert((await captureCheckout()).some((element) => element.name === "Order presses: 0"),
    "click dispatch pressed the order overlay");

  for (const challenge of ["split", "prompt", "digits", "frame", "hcaptcha"]) {
    const { frame: navigation } = await writeCommand(service, scenario, {
      type: "navigate", commandId: `challenge-${challenge}`,
      url: `${service.origin}/checkout-fixture?challenge=${challenge}`,
    }, service.cursor());
    assert(navigation.event.ok === true, `could not open the ${challenge} fixture`);
    await readCommand(service, scenario, {
      type: "wait", commandId: `challenge-idle-${challenge}`, for: "idle",
    });
    const { frame } = await readCommand(service, scenario, {
      type: "capture_elements", commandId: `capture-${challenge}`, scope: "document", view: "all", limit: 10, changesOnly: false,
    });
    assert(frame.event.status === "error" && frame.event.reason === "security_check",
      `did not stop for the ${challenge} verification prompt: ${JSON.stringify(frame.event)}`);
  }
  await closeScenario(browser, service, scenario);

  async function captureCheckout() {
    return requireElementsResult(await readCommand(service, scenario, {
      type: "capture_elements",
      commandId: `checkout-capture-${service.cursor()}`,
      scope: "document",
      view: "all",
      limit: 30,
      changesOnly: false,
    }), "snapshot").elements;
  }
}

async function runSemanticElements(browser, service) {
  const { scenario } = await provisionScenario(
    service,
    "semantic",
    `${service.origin}/semantic`,
  );
  const initial = requireElementsResult(
    await readCommand(service, scenario, {
      type: "capture_elements",
      commandId: `semantic-snapshot-${scenario.sequence}`,
      scope: "viewport",
      view: "interactive",
      limit: 80,
      changesOnly: false,
    }),
    "snapshot",
  );
  assert(initial.elements.length <= 80, "default semantic snapshot exceeded 80 descriptors");
  assert(
    Buffer.byteLength(JSON.stringify(initial), "utf8") <= 32 * 1024,
    "default semantic snapshot exceeded 32 KiB",
  );
  const paged = requireElementsResult(
    await readCommand(service, scenario, {
      type: "capture_elements",
      commandId: `semantic-document-${scenario.sequence}`,
      scope: "document",
      view: "interactive",
      limit: 80,
      changesOnly: false,
    }),
    "snapshot",
  );
  assert(
    Buffer.byteLength(JSON.stringify(paged), "utf8") <= 32 * 1024,
    "document semantic snapshot exceeded 32 KiB",
  );
  assert(paged.page.hasMore && paged.page.cursor, "large document fixture did not paginate");
  const initialCursor = paged.page.cursor;

  const late = requireElementsResult(
    await readCommand(service, scenario, {
      type: "find_elements",
      commandId: `semantic-find-late-${scenario.sequence}`,
      query: "Late offscreen target",
      roles: ["button"],
      match: "exact",
      includeHidden: false,
      limit: 20,
    }),
    "find",
  );
  assert(
    !JSON.stringify(late).includes("Fixture button 5000"),
    "offscreen find emitted intervening page content",
  );
  const lateRef = late.elements.find((element) => element.name === "Late offscreen target")?.ref;
  assert(typeof lateRef === "string", "find did not return the late offscreen ref");

  const inspected = requireElementsResult(
    await readCommand(service, scenario, {
      type: "inspect_elements",
      commandId: `semantic-inspect-${scenario.sequence}`,
      ref: lateRef,
      depth: 3,
      limit: 80,
      includeBounds: true,
    }),
    "inspect",
  );
  assert(
    inspected.elements.some((element) => element.ref === lateRef && element.relation === "match"),
    "inspect did not preserve the target ref",
  );
  const continued = requireElementsResult(
    await readCommand(service, scenario, {
      type: "continue_elements",
      commandId: `semantic-next-${scenario.sequence}`,
      cursor: initialCursor,
    }),
    "next",
  );
  assert(continued.snapshot.generation === paged.snapshot.generation, "next reminted refs");
  const clickLate = await writeCommand(service, scenario, {
    type: "click",
    commandId: `semantic-click-late-${scenario.sequence}`,
    ref: lateRef,
  }, service.cursor());
  assert(clickLate.frame.event.ok === true, "find/inspect/next did not preserve a usable ref");

  for (const query of [
    "Same-process frame target",
    "OOPIF frame target",
    "Shadow DOM target",
  ]) {
    const found = requireElementsResult(
      await readCommand(service, scenario, {
        type: "find_elements",
        commandId: `semantic-find-${query.toLowerCase().replaceAll(" ", "-")}-${scenario.sequence}`,
        query,
        roles: ["button"],
        match: "exact",
        includeHidden: false,
        limit: 20,
      }),
      "find",
    );
    assert(found.elements.some((element) => element.name === query), `find missed ${query}`);
  }

  const updater = requireElementsResult(
    await readCommand(service, scenario, {
      type: "find_elements",
      commandId: `semantic-find-updater-${scenario.sequence}`,
      query: "Update semantic status",
      roles: ["button"],
      match: "exact",
      includeHidden: false,
      limit: 20,
    }),
    "find",
  ).elements.find((element) => element.name === "Update semantic status")?.ref;
  assert(typeof updater === "string", "find did not return the custom-handler ref");
  const updateResult = await writeCommand(service, scenario, {
    type: "click",
    commandId: `semantic-click-updater-${scenario.sequence}`,
    ref: updater,
  }, service.cursor());
  assert(updateResult.frame.event.ok === true, "custom click handler did not execute");
  await new Promise((resolve) => setTimeout(resolve, 100));

  const delta = requireElementsResult(
    await readCommand(service, scenario, {
      type: "capture_elements",
      commandId: `semantic-delta-${scenario.sequence}`,
      scope: "document",
      view: "all",
      limit: 80,
      changesOnly: true,
    }),
    "snapshot",
  );
  assert(delta.delta?.applied === true, "same-document semantic delta was not applied");
  assert(
    (delta.delta.added + delta.delta.changed + delta.delta.removed) > 0,
    "same-document semantic delta did not report the status update",
  );
  const stale = await writeCommand(service, scenario, {
    type: "click",
    commandId: `semantic-click-stale-${scenario.sequence}`,
    ref: lateRef,
  }, service.cursor());
  assert(
    stale.frame.event.ok === false && stale.frame.event.reason === "stale_ref",
    "fresh semantic capture did not stale the prior ref",
  );

  const replaceable = requireElementsResult(
    await readCommand(service, scenario, {
      type: "find_elements",
      commandId: `semantic-find-replaceable-${scenario.sequence}`,
      query: "Replaceable target",
      roles: ["button"],
      match: "exact",
      includeHidden: false,
      limit: 20,
    }),
    "find",
  ).elements.find((element) => element.name === "Replaceable target")?.ref;
  assert(typeof replaceable === "string", "find did not return the replaceable ref");
  const replaced = await writeCommand(service, scenario, {
    type: "click",
    commandId: `semantic-click-replaced-${scenario.sequence}`,
    ref: replaceable,
  }, service.cursor());
  assert(
    replaced.frame.event.ok === false && replaced.frame.event.reason === "target_changed",
    "a target replaced after pointer movement was not rejected as target_changed",
  );

  const beforeEviction = requireElementsResult(
    await readCommand(service, scenario, {
      type: "capture_elements",
      commandId: `semantic-before-eviction-${scenario.sequence}`,
      scope: "document",
      view: "interactive",
      limit: 1,
      changesOnly: false,
    }),
    "snapshot",
  );
  const evictionCursor = beforeEviction.page.cursor;
  const evictionRef = beforeEviction.elements[0]?.ref;
  assert(evictionCursor && evictionRef, "worker-eviction fixture did not mint refs and a cursor");
  const restartCursor = service.cursor();
  await stopExtensionWorker(browser.client, browser.worker, browser.panel.sessionId);
  await panelCommand(browser.client, browser.panel.sessionId, { type: "getState" }, "true");
  browser.worker = await attachWorker(browser.client);
  await browser.client.call("Runtime.enable", {}, browser.worker.sessionId);
  await service.waitFor(
    (event) => event.kind === "control" && event.frame.type === "device_hello",
    restartCursor,
  );
  service.sendControl({
    type: "provision",
    ...closureFence(scenario),
    allowedOrigins: [service.origin],
    policyVersion: 1,
    sessionTicket: `semantic-recovery-ticket-${scenario.sequence}`,
  });
  await service.waitFor(
    (event) =>
      event.kind === "session" &&
      event.sessionId === scenario.sessionId &&
      event.frame.type === "hello",
    restartCursor,
  );

  const evictedCursor = await readCommand(service, scenario, {
    type: "continue_elements",
    commandId: `semantic-evicted-cursor-${scenario.sequence}`,
    cursor: evictionCursor,
  });
  assert(
    evictedCursor.frame.event.type === "elements_result" &&
      evictedCursor.frame.event.status === "error" &&
      evictedCursor.frame.event.reason === "snapshot_expired",
    "worker eviction did not expire the semantic snapshot behind the cursor",
  );
  const evictedRef = await readCommand(service, scenario, {
    type: "inspect_elements",
    commandId: `semantic-evicted-ref-${scenario.sequence}`,
    ref: evictionRef,
    depth: 3,
    limit: 80,
    includeBounds: false,
  });
  assert(
    evictedRef.frame.event.type === "elements_result" &&
      evictedRef.frame.event.status === "error" &&
      evictedRef.frame.event.reason === "snapshot_expired",
    "worker eviction did not expire the semantic snapshot behind the ref",
  );

  const refreshed = requireElementsResult(
    await readCommand(service, scenario, {
      type: "find_elements",
      commandId: `semantic-find-after-eviction-${scenario.sequence}`,
      query: "Late offscreen target",
      roles: ["button"],
      match: "exact",
      includeHidden: false,
      limit: 20,
    }),
    "find",
  );
  assert(
    refreshed.snapshot.generation > beforeEviction.snapshot.generation,
    "find after worker eviction did not mint a newer snapshot generation",
  );

  const legacy = await readCommand(service, scenario, {
    type: "snapshot",
    commandId: `semantic-legacy-baseline-${scenario.sequence}`,
    mode: "a11y",
  });
  assert(
    legacy.frame.event.type === "snapshot_result",
    "representative legacy snapshot did not complete",
  );
  const legacyBytes = Buffer.byteLength(JSON.stringify(legacy.frame.event), "utf8");
  const semanticBytes = [initial, paged, beforeEviction].map((event) =>
    Buffer.byteLength(JSON.stringify(event), "utf8"));
  assert(
    semanticBytes.every((bytes) => bytes <= legacyBytes),
    "a representative semantic result exceeded the legacy renderer",
  );
  const reductions = semanticBytes
    .map((bytes) => 1 - bytes / legacyBytes)
    .sort((left, right) => left - right);
  assert(
    reductions[1] >= 0.7,
    `semantic median output reduction was below 70%: ${JSON.stringify(reductions)}`,
  );

  await closeScenario(browser, service, scenario);
}

async function closeScenario(browser, service, scenario) {
  const closeCursor = service.cursor();
  service.sendControl({ type: "close_lease", ...closureFence(scenario) });
  await service.waitFor(
    (event) =>
      event.kind === "control" &&
      event.frame.type === "closed" &&
      event.frame.sessionId === scenario.sessionId,
    closeCursor,
  );
  await waitForManagerIdle(browser.client, browser.panel.sessionId);
}

async function writeCommand(service, scenario, command, after) {
  const attemptId = `${command.commandId}-attempt`;
  const fingerprint = "a".repeat(64);
  service.sendSession(scenario.sessionId, {
    type: "write_prepare",
    ...commandFence(scenario, attemptId),
    commandId: command.commandId,
    commandType: command.type,
    requestFingerprint: fingerprint,
  });
  const ready = await service.waitFor(
    (event) =>
      event.kind === "session" &&
      event.sessionId === scenario.sessionId &&
      event.frame.type === "write_ready" &&
      event.frame.attemptId === attemptId,
    after,
  );
  service.sendSession(scenario.sessionId, {
    type: "write_grant",
    ...commandFence(scenario, attemptId),
    command,
  });
  const result = await service.waitFor(
    (event) =>
      event.kind === "session" &&
      event.sessionId === scenario.sessionId &&
      event.frame.type === "command_result" &&
      event.frame.commandId === command.commandId,
    ready.index + 1,
  );
  service.sendSession(scenario.sessionId, {
    type: "result_ack",
    attemptId,
    commandId: command.commandId,
  });
  return result;
}

function commandFence(scenario, attemptId) {
  return {
    attemptId,
    deadlineAt: new Date(Date.now() + 20_000).toISOString(),
    leaseId: scenario.leaseId,
    leaseEpoch: scenario.leaseEpoch,
    browserEpoch: scenario.browserEpoch,
  };
}

async function stopExtensionWorker(client, worker, controllerSessionId) {
  await client.call("ServiceWorker.enable", {}, controllerSessionId);
  const version = await waitForCdpEvent(
    client,
    (event) =>
      event.sessionId === controllerSessionId &&
      event.method === "ServiceWorker.workerVersionUpdated" &&
      event.params.versions?.find((candidate) => candidate.scriptURL === worker.url),
  );
  const workerVersion = version.params.versions.find(
    (candidate) => candidate.scriptURL === worker.url,
  );
  await client.call("Target.detachFromTarget", { sessionId: worker.sessionId }).catch(() => {});
  await client.call(
    "ServiceWorker.stopWorker",
    { versionId: workerVersion.versionId },
    controllerSessionId,
  );
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { targetInfos } = await client.call("Target.getTargets");
    if (!targetInfos.some((target) => target.targetId === worker.targetId)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("extension service worker did not stop");
}

async function waitForCdpEvent(client, predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const event = [...client.events].reverse().find((candidate) => predicate(candidate));
    if (event !== undefined) return event;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("expected CDP event did not arrive");
}

async function waitForManagerIdle(client, sessionId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = await evaluate(
      client,
      sessionId,
      `chrome.storage.session.get("understudy:assignments").then((value) => value["understudy:assignments"] ?? null)`,
    );
    if (
      state !== null &&
      state.assignments?.length === 0 &&
      state.ownedWindows?.length === 0 &&
      state.closedOutbox?.length === 0 &&
      state.vacatedLeases?.length === 0
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("extension session manager did not converge to an idle inventory");
}

async function stopChrome(child) {
  signalChromeGroup(child, "SIGTERM");
  if (child.exitCode === null) {
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
  }
  signalChromeGroup(child, "SIGKILL");
}

function signalChromeGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function removeProfile(directory) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return;
    } catch (error) {
      if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(error?.code) || attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/snap/bin/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  throw new Error("local Chrome not found; set CHROME_PATH");
}

async function devtoolsUrl(directory, child) {
  const activePort = path.join(directory, "DevToolsActivePort");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Chrome exited before CDP startup (${child.exitCode})`);
    const stderrMatch = chromeStderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (stderrMatch?.[1]) return stderrMatch[1];
    try {
      const [port, socketPath] = (await readFile(activePort, "utf8")).trim().split("\n");
      if (port && socketPath) return `ws://127.0.0.1:${port}${socketPath}`;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chrome did not publish DevToolsActivePort");
}

async function attachWorker(client) {
  const diagnostics = new Map();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { targetInfos } = await client.call("Target.getTargets");
    const targets = targetInfos.filter((candidate) =>
      candidate.type === "service_worker" &&
      candidate.url.startsWith("chrome-extension://"),
    );
    for (const target of targets) {
      const { sessionId } = await client.call("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      });
      try {
        await client.call("Runtime.enable", {}, sessionId);
        const candidateManifest = await evaluate(
          client,
          sessionId,
          "typeof chrome === 'object' && chrome.runtime?.getManifest?.()",
        );
        diagnostics.set(target.targetId, `${target.url} ${JSON.stringify(candidateManifest)}`);
        if (candidateManifest?.name === manifest.name && candidateManifest.version === manifest.version) {
          return { targetId: target.targetId, sessionId, url: target.url };
        }
      } catch (error) {
        diagnostics.set(target.targetId, `${target.url} ${error instanceof Error ? error.message : String(error)}`);
      }
      await client.call("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `extension service worker did not start; candidates: ${[...diagnostics.values()].join(" | ") || "none"}`,
  );
}

async function attachExtensionPage(client, workerUrl) {
  const extensionUrl = new URL(workerUrl);
  const pageUrl = `${extensionUrl.protocol}//${extensionUrl.host}/sidepanel.html`;
  const { targetId } = await client.call("Target.createTarget", { url: pageUrl });
  const { sessionId } = await client.call("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  await client.call("Runtime.enable", {}, sessionId);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ready = `location.href === ${JSON.stringify(pageUrl)} && document.readyState === 'complete' && typeof chrome === 'object' && typeof chrome.runtime?.connect === 'function'`;
    if (await evaluate(client, sessionId, ready).catch(() => false)) {
      return { targetId, sessionId };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("extension side panel did not load");
}

async function evaluate(client, sessionId, expression) {
  const result = await client.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  if (result.exceptionDetails) {
    throw new Error(
      `extension evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
    );
  }
  return result.result.value;
}

function panelCommand(client, sessionId, message, condition) {
  return evaluate(client, sessionId, `new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({name: "panel"});
    const timer = setTimeout(() => { port.disconnect(); reject(new Error("panel timeout")); }, 10000);
    port.onMessage.addListener((state) => {
      if (state?.type === "state" && (${condition})) {
        clearTimeout(timer);
        port.disconnect();
        resolve(state);
      }
    });
    port.postMessage(${JSON.stringify(message)});
  })`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
