import type { ElementDescriptor } from "@understudy/protocol";

// The deterministic gate follows Nanobrowser's interaction gate design (Apache-2.0).
const ORDER_NAME = /^pay(?:$|\p{P}|\s+(?:now\b|with\b|by\b|on\b|for\b|later\b|\p{Sc}|\d))|\b(?:(?:place|confirm|submit|complete|finalize)\s+(?:(?:your|my|the)\s+)?order|confirm\s+and\s+pay|complete\s+(?:your\s+)?purchase|cash\s+on\s+delivery)\b|(?:[اإ]دفع|دفع الآن|الدفع الآن|تأكيد (?:الطلب|طلبك)|[اإ]تمام (?:الطلب|الشراء)|[اإ]كمال الطلب|تقديم الطلب|الدفع عند الاستلام)/iu;
const CARD_NAME = /\b(?:(?:card|cc)\s*(?:number|no|holder|exp|expiry|expiration|security code)|name on (?:the )?card|(?:expiry|expiration) (?:date|month|year)|mm\s*\/\s*yy(?:yy)?|cvv2?|cvc2?|cvn|csc)\b|(?:رقم البطاقة|اسم حامل البطاقة|تاريخ انتهاء البطاقة|رمز أمان البطاقة)/iu;
const SECURITY_CODE_NAME = /\b(?:(?:one[ -]time|verification|authentication)\s+(?:passcode|password|code)|otp|(?:enter|send|resend)\s+(?:(?:the|your|a|new)\s+)?security code)\b|(?:رمز التحقق|رمز المصادقة|رمز الأمان|رمز لمرة واحدة)/iu;
const SECURITY_PROMPT_NAME = /\b(?:captcha|recaptcha|hcaptcha|security check|two[ -](?:step|factor) verification|verify (?:that )?you(?:'re| are) (?:a )?human|human verification)\b|(?:تحقق أمني|التحقق الأمني|تحقق من أنك إنسان)/iu;
const BARE_SECURITY_CODE = /^security code$/iu;
const PAYMENT_PROVIDER_HOSTS = [
  "adyen.com",
  "amazonpaymentservices.com",
  "braintreegateway.com",
  "checkout.com",
  "payfort.com",
  "paypal.com",
  "stripe.com",
];

type ElementFacts = Pick<Partial<ElementDescriptor>, "role" | "name" | "description" | "form">;

function normalizedLabel(value: string | undefined): string {
  return (value ?? "").normalize("NFKC").replace(/[\p{Mark}\u0640]/gu, "").replace(/[\s_-]+/gu, " ").trim();
}

export function isOrderPlacementControl(element: ElementFacts): boolean {
  return ["button", "link", "menuitem"].some((role) => role === element.role) &&
    [element.name, element.description].some((label) => ORDER_NAME.test(normalizedLabel(label)));
}

export function isCardField(element: ElementFacts): boolean {
  const autocomplete = element.form?.autocomplete?.toLowerCase().split(/\s+/) ?? [];
  return autocomplete.some((token) => token.startsWith("cc-")) ||
    (["textbox", "searchbox", "spinbutton", "combobox"].some((role) => role === element.role) &&
      [element.name, element.form?.placeholder].some((label) => CARD_NAME.test(normalizedLabel(label))));
}

export function isSecurityCheck(element: ElementFacts, cardContext = false): boolean {
  const labels = [element.name, element.description, element.form?.placeholder].map(normalizedLabel);
  if (element.form?.autocomplete?.toLowerCase().split(/\s+/).includes("one-time-code")) {
    return true;
  }
  if (["textbox", "searchbox", "spinbutton"].some((role) => role === element.role)) {
    return labels.some((label) => SECURITY_CODE_NAME.test(label) || (!cardContext && BARE_SECURITY_CODE.test(label)));
  }
  if (["heading", "dialog", "alert", "alertdialog", "iframe", "Iframe"].some((role) => role === element.role)) {
    return labels.some((label) => SECURITY_PROMPT_NAME.test(label) || SECURITY_CODE_NAME.test(label) ||
      (!cardContext && BARE_SECURITY_CODE.test(label)));
  }
  return false;
}

export const PAYMENT_PROBE_RULES = {
  order: ORDER_NAME.source,
  card: CARD_NAME.source,
  code: SECURITY_CODE_NAME.source,
  challenge: SECURITY_PROMPT_NAME.source,
  bareCode: BARE_SECURITY_CODE.source,
  paymentHosts: PAYMENT_PROVIDER_HOSTS,
};

export function isPaymentProviderFrame(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.replace(/\.$/u, "");
    return PAYMENT_PROVIDER_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

export function isCaptchaFrame(value: string): boolean {
  try {
    const { hostname, pathname } = new URL(value);
    return (hostname === "www.google.com" || hostname === "www.recaptcha.net") &&
      /\/recaptcha\/(?:api2|enterprise)\/bframe$/.test(pathname) ||
      hostname.endsWith(".hcaptcha.com") && pathname.includes("/challenge");
  } catch {
    return false;
  }
}

export type PaymentProbeMode = "type" | "activate" | "submit";
export interface PaymentProbeResult {
  target: "allowed" | "payment" | "security" | "missing";
}

export const FOCUSED_ELEMENT_EXPRESSION = `(() => {
  let target = document.activeElement;
  while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
  return target === document.body || target === document.documentElement ? null : target;
})()`;

export const PAYMENT_TARGET_PROBE = String.raw`function (rules, mode, requireFocused) {
  const label = (value) => (value ?? "").normalize("NFKC")
    .replace(/[\p{Mark}\u0640]/gu, "").replace(/[\s_-]+/gu, " ").trim();
  const order = new RegExp(rules.order, "iu");
  const card = new RegExp(rules.card, "iu");
  const code = new RegExp(rules.code, "iu");
  const challenge = new RegExp(rules.challenge, "iu");
  const bareCode = new RegExp(rules.bareCode, "iu");
  const hostMatches = (host, domain) => host === domain || host.endsWith("." + domain);
  const isPaymentUrl = (value) => {
    try {
      const hostname = new URL(value).hostname.replace(/\.$/u, "");
      return rules.paymentHosts.some((host) => hostMatches(hostname, host));
    } catch {
      return false;
    }
  };
  const isCaptchaFrame = (frame) => {
    if (challenge.test(label(frame.title))) return true;
    try {
      const url = new URL(frame.src || "about:blank", location.href);
      return (hostMatches(url.hostname, "google.com") || hostMatches(url.hostname, "recaptcha.net")) &&
        /\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)$/.test(url.pathname) ||
        hostMatches(url.hostname, "hcaptcha.com") || url.hostname === "challenges.cloudflare.com";
    } catch {
      return false;
    }
  };
  const visible = (element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility === "visible";
  };
  const attr = (element, name) => element.getAttribute(name) ?? "";
  const autocomplete = (field) => attr(field, "autocomplete").toLowerCase().split(/\s+/);
  const labels = (element) => {
    const root = element.getRootNode();
    const associated = (kind) => attr(element, kind).split(/\s+/)
      .map((id) => id ? root.getElementById?.(id)?.textContent : "").join(" ");
    return [attr(element, "aria-label"), attr(element, "aria-description"),
      associated("aria-labelledby"), associated("aria-describedby"), attr(element, "title"),
      ...Array.from(element.labels ?? [], (item) => item.textContent)];
  };
  const inputSelector = 'input:not([type="hidden" i]), select, textarea, [role="textbox"], [contenteditable="true"]';
  const isCardField = (field) => field.matches(inputSelector) &&
    (autocomplete(field).some((token) => token.startsWith("cc-")) ||
      [...labels(field), attr(field, "placeholder"),
        attr(field, "name").replace(/([a-z])([A-Z])/g, "$1 $2"),
        field.id.replace(/([a-z])([A-Z])/g, "$1 $2")].some((value) => card.test(label(value))));
  const orderSelector = 'button, a[href], input[type="submit" i], input[type="button" i], [role="button"], [role="link"], [role="menuitem"]';
  const isOrderControl = (element) => element.matches(orderSelector) &&
    [...labels(element), element.textContent, element instanceof HTMLInputElement && attr(element, "value") || ""]
      .some((value) => order.test(label(value)));
  const ancestors = function* (element) {
    for (let node = element; node instanceof Element;) {
      yield node;
      node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host;
    }
  };

  const target = this;
  if (!(target instanceof Element) || !target.isConnected) return { target: "missing" };
  if (requireFocused && target.getRootNode().activeElement !== target) return { target: "missing" };

  if (window !== window.top && [location.href, ...Array.from(location.ancestorOrigins)].some(isPaymentUrl)) {
    return { target: "payment" };
  }
  const chain = [...ancestors(target)];
  if (chain.some(isCardField) || (mode !== "type" && chain.some(isOrderControl))) {
    return { target: "payment" };
  }
  if (chain.some((node) => autocomplete(node).includes("one-time-code") ||
    node.matches(inputSelector) && [...labels(node), attr(node, "placeholder")].some((value) => {
      const name = label(value);
      return code.test(name) || bareCode.test(name);
    }))) {
    return { target: "security" };
  }
  if (Array.from(document.querySelectorAll('input[autocomplete~="one-time-code" i], iframe')).some((node) =>
    visible(node) && (!(node instanceof HTMLIFrameElement) || isCaptchaFrame(node)))) {
    return { target: "security" };
  }
  if (mode !== "type") {
    const form = chain.find((node) => node instanceof HTMLFormElement || node.form instanceof HTMLFormElement);
    const owner = form instanceof HTMLFormElement ? form : form?.form;
    const fields = owner === undefined
      ? [...new Set([target.getRootNode(), document])].flatMap((root) => Array.from(root.querySelectorAll(inputSelector)))
      : Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(owner));
    if (fields.some(isCardField) || mode === "submit" && owner !== undefined && fields.some(isOrderControl)) {
      return { target: "payment" };
    }
  }
  return { target: "allowed" };
}`;
