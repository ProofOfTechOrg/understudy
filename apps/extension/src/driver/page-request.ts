// CDP receives a packaged function declaration and passes command data as arguments.
export const PAGE_REQUEST_FUNCTION = String.raw`async function (request) {
  if (self.origin !== request.origin || location.origin !== request.origin) {
    return { reason: "navigation_blocked" };
  }
  const remaining = request.deadlineAt - Date.now();
  if (remaining <= 0) return { reason: "timeout" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "manual",
      cache: "no-store",
      headers: request.body === undefined
        ? { accept: "application/json" }
        : { accept: "application/json", "content-type": "application/json" },
      body: request.body,
      signal: controller.signal,
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { reason: "navigation_blocked" };
    }
    if (response.url && new URL(response.url).origin !== request.origin) {
      return { reason: "navigation_blocked" };
    }
    if (response.status === 204 || response.status === 205) {
      return { status: response.status, json: "null" };
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^\s*application\/(?:json|[\w.+-]+\+json)(?:\s*;|\s*$)/i.test(contentType) || response.body === null) {
      return { reason: "action_failed" };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let json = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > request.maxBytes) return { reason: "result_too_large" };
      json += decoder.decode(chunk.value, { stream: true });
    }
    return { status: response.status, json: json + decoder.decode() };
  } catch {
    return { reason: controller.signal.aborted ? "timeout" : "action_failed" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}`;
