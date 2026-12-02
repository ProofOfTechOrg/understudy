import type { ElementDescriptor } from "@understudy/protocol";
import { CLICK_ROLES } from "./semantic/normalize";

// The deterministic gate follows Nanobrowser's interaction gate design (Apache-2.0).
const ORDER_NAME = /^pay(?:$|\p{P}|\s+(?:now\b|with\b|by\b|on\b|for\b|later\b|(?:[a-z]{3}\s*)?(?:\p{Sc}|\+?[.,٫]?\d)))|\b(?:(?:place|confirm|submit|complete|finalize)\s+(?:(?:your|my|the)\s+)?order|order now|confirm\s*(?:and|&)\s*pay|(?:confirm|complete)\s+(?:your\s+)?purchase|(?:complete|submit|make|confirm)\s+(?:your\s+)?payment)\b|^(?:cash on delivery|الدفع عند (?:الاستلام|التوصيل)|(?:الدفع|دفع) الان)\p{P}*$|^ادفع(?:\p{P}*$|\s+(?:الان|نقدا|عند (?:الاستلام|التوصيل)|بالبطاقه)(?:\p{P}*$|\s+\d)|\s+(?:(?:[a-z]{3}|درهم)\s+)?(?:\p{Sc}|\d))|(?:اطلب الان|(?:تاكيد|اتمام|اكمال|تقديم|ارسال) (?:الطلب|طلبك|الشراء|الدفع))/iu;
const CARD_NAME = /\b(?:(?:card|cc)\s*(?:number|no|holder|exp|expiry|expiration|security code)|name on (?:the )?card|(?:expiry|expiration) (?:date|month|year)|mm\s*\/\s*yy(?:yy)?|cvv2?|cvc2?|cvn|csc)\b|(?:رقم البطاقه|اسم حامل البطاقه|تاريخ انتهاء البطاقه|رمز امان البطاقه)/iu;
const SECURITY_CODE_NAME = /\b(?:(?:one time|verification|authentication|confirmation|authenticator|2fa)\s+(?:passcode|password|code)|otp|(?:enter|type)\s+(?:(?:the|your|a)\s+)?(?:\d+\s+digits?\s+)?(?:(?:sms|email|login|sign in)\s+)?(?:passcode|code))\b|(?:رمز التحقق|رمز المصادقه|(?:رمز|كلمه المرور) لمره واحده|(?:ادخل|ادخلي|اكتب|يرجي ادخال) (?:الرمز|رمز))/iu;
const SECURITY_PROMPT_NAME = /^(?:captcha|recaptcha|hcaptcha)$|\b(?:security check|two (?:step|factor) verification|verify (?:that )?you(?:['’]re| are) (?:a )?human|human verification)\b|(?:تحقق امني|التحقق الامني|تحقق من انك انسان)/iu;
const AMBIGUOUS_SECURITY_CODE = /\bsecurity code\b|رمز الامان/iu;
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
  return (value ?? "").normalize("NFKC")
    .replace(/[\p{Mark}\p{Cf}\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا").replace(/ى/gu, "ي").replace(/ة/gu, "ه")
    .replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.charCodeAt(0) & 0xf))
    .replace(/[\s_\p{Dash}]+/gu, " ").trim();
}

export function isOrderPlacementControl(element: ElementFacts, clickable = false): boolean {
  return (clickable || CLICK_ROLES.has(element.role ?? "")) &&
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
  if (isCardField(element)) return false;
  const code = labels.some((label) => SECURITY_CODE_NAME.test(label) ||
    (!cardContext && AMBIGUOUS_SECURITY_CODE.test(label)));
  if (["textbox", "searchbox", "spinbutton"].some((role) => role === element.role)) {
    return code;
  }
  if (["heading", "dialog", "alert", "alertdialog", "StaticText"].some((role) => role === element.role)) {
    return code || labels.some((label) => SECURITY_PROMPT_NAME.test(label));
  }
  return false;
}

export const PAYMENT_PROBE_RULES = {
  order: ORDER_NAME.source,
  card: CARD_NAME.source,
  code: SECURITY_CODE_NAME.source,
  challenge: SECURITY_PROMPT_NAME.source,
  ambiguousCode: AMBIGUOUS_SECURITY_CODE.source,
  clickRoles: [...CLICK_ROLES],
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

export type PaymentProbeMode = "type" | "activate" | "submit";
export interface PaymentProbeResult {
  target: "allowed" | "payment" | "security" | "missing";
}

export const FOCUSED_ELEMENT_EXPRESSION = `(() => {
  let target = document.activeElement;
  while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
  return target === document.body || target === document.documentElement ? null : target;
})()`;

export const ONSCREEN_ELEMENT_PROBE = String.raw`function () {
  const element = this instanceof Text ? this.parentElement : this;
  if (!(element instanceof Element) || !element.isConnected ||
      !element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) {
    return false;
  }
  const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  return width > 0 && height > 0 && right > x && bottom > y &&
    left < x + (viewport?.width ?? window.innerWidth) && top < y + (viewport?.height ?? window.innerHeight);
}`;

const PAYMENT_PROBE_HELPERS = String.raw`
  const label = (value) => (value ?? "").normalize("NFKC")
    .replace(/[\p{Mark}\p{Cf}\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا").replace(/ى/gu, "ي").replace(/ة/gu, "ه")
    .replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.charCodeAt(0) & 0xf))
    .replace(/[\s_\p{Dash}]+/gu, " ").trim();
  const card = new RegExp(rules.card, "iu");
  const code = new RegExp(rules.code, "iu");
  const challenge = new RegExp(rules.challenge, "iu");
  const ambiguousCode = new RegExp(rules.ambiguousCode, "iu");
  const visible = (element) => (${ONSCREEN_ELEMENT_PROBE}).call(element);
  const hostMatches = (host, domain) => host === domain || host.endsWith("." + domain);
  const captchaFrameKind = (value) => {
    if (!value) return undefined;
    try {
      const url = new URL(value, location.href);
      const host = url.hostname.replace(/\.$/u, "");
      if (hostMatches(host, "google.com") || hostMatches(host, "recaptcha.net")) {
        if (/\/recaptcha\/(?:api2|enterprise)\/bframe$/.test(url.pathname)) return "challenge";
        if (/\/recaptcha\/(?:api2|enterprise)\/anchor$/.test(url.pathname)) {
          return url.searchParams.get("size")?.toLowerCase() === "invisible" ? "passive" : "challenge";
        }
      }
      if (hostMatches(host, "hcaptcha.com")) {
        const frame = new URLSearchParams(url.hash.slice(1)).get("frame");
        if (frame === "challenge") return "challenge";
        if (frame === "checkbox") return "passive";
      }
      if (host === "challenges.cloudflare.com") return "challenge";
    } catch {
      return undefined;
    }
  };
  const attr = (element, name) => element.getAttribute(name) ?? "";
  const autocomplete = (field) => attr(field, "autocomplete").toLowerCase().split(/\s+/);
  const labels = (element) => {
    const root = element.getRootNode();
    const associated = (kind) => attr(element, kind).split(/\s+/)
      .map((id) => id ? root.getElementById?.(id)?.textContent : "").join(" ");
    return [attr(element, "aria-label"), attr(element, "aria-description"),
      associated("aria-labelledby"), associated("aria-describedby"), attr(element, "title"), attr(element, "alt"),
      ...Array.from(element.labels ?? [], (item) => item.textContent)];
  };
  const inputSelector = 'input:not([type="hidden" i]), select, textarea, [role="textbox"], [contenteditable="true"]';
  const isCardField = (field) => field.matches(inputSelector) &&
    (autocomplete(field).some((token) => token.startsWith("cc-")) ||
      [...labels(field), attr(field, "placeholder"),
        attr(field, "name").replace(/([a-z])([A-Z])/g, "$1 $2"),
        field.id.replace(/([a-z])([A-Z])/g, "$1 $2")].some((value) => card.test(label(value))));
  const isCodeLabel = (value, cardContext) => {
    const name = label(value);
    return code.test(name) || (!cardContext && ambiguousCode.test(name));
  };
  const isDigitField = (element) => element?.matches('input[maxlength="1"]:not([type="hidden" i])') &&
    visible(element);
  const isSplitCode = (first) => {
    if (!isDigitField(first) || isDigitField(first.previousElementSibling)) return false;
    let count = 1;
    for (let field = first.nextElementSibling; count <= 8 && isDigitField(field); field = field.nextElementSibling) {
      count++;
    }
    return count >= 4 && count <= 8;
  };
  const pageHasSecurityCheck = (root) => {
    const pending = [root];
    while (pending.length > 0) {
      const scope = pending.pop();
      const fields = [...scope.querySelectorAll(inputSelector)];
      const cardContext = fields.some(isCardField);
      if (fields.some((field) => visible(field) && (
        autocomplete(field).includes("one-time-code") ||
        isSplitCode(field) ||
        !isCardField(field) && [...labels(field), attr(field, "placeholder")]
          .some((value) => isCodeLabel(value, cardContext))
      ))) return true;
      const prompts = 'h1, h2, h3, h4, h5, h6, p, label, legend, div, span, [role="heading"], dialog, [role="dialog"], [role="alert"], [role="alertdialog"]';
      if (Array.from(scope.querySelectorAll(prompts)).some((element) => {
        const text = element.textContent;
        if (!text || text.length > 256 || !(challenge.test(label(text)) || isCodeLabel(text, cardContext))) return false;
        if (!visible(element)) return false;
        const rendered = element.innerText ?? text;
        return challenge.test(label(rendered)) || isCodeLabel(rendered, cardContext);
      })) return true;
      if (Array.from(scope.querySelectorAll("iframe, frame")).some((frame) =>
        captchaFrameKind(frame.src) === "challenge" && visible(frame)
      )) return true;
      for (const element of scope.querySelectorAll("*")) {
        if (element.shadowRoot) pending.push(element.shadowRoot);
      }
    }
    return false;
  };
`;

export const PAGE_SECURITY_EXPRESSION = String.raw`(() => {
  const rules = ${JSON.stringify(PAYMENT_PROBE_RULES)};
  ${PAYMENT_PROBE_HELPERS}
  const frame = window === window.top ? undefined : captchaFrameKind(location.href);
  if (frame === "passive") return "passive";
  return frame === "challenge" || pageHasSecurityCheck(document) ? "security" : "clear";
})()`;

export const PAYMENT_TARGET_PROBE = String.raw`function (rules, mode, requireFocused, expected) {
  ${PAYMENT_PROBE_HELPERS}
  const order = new RegExp(rules.order, "iu");
  const isPaymentUrl = (value) => {
    try {
      const hostname = new URL(value).hostname.replace(/\.$/u, "");
      return rules.paymentHosts.some((host) => hostMatches(hostname, host));
    } catch {
      return false;
    }
  };
  const isOrderControl = (element, isTarget = false) => {
    if (element.matches("html, body, form")) return false;
    const affordance = isTarget ||
      element.matches('button, a, input[type="submit" i], input[type="button" i], input[type="image" i], [onclick], [tabindex]') ||
      typeof element.onclick === "function" || rules.clickRoles.includes(attr(element, "role")) ||
      getComputedStyle(element).cursor === "pointer";
    const text = element.textContent;
    if (!affordance) {
      // A listener registered through addEventListener need not expose a DOM affordance.
      const name = text.length <= 128 ? label(text) : "";
      return name !== "" && name.match(order)?.[0] === name;
    }
    return [...labels(element), text.length <= 512 ? text : "",
      element instanceof HTMLInputElement ? attr(element, "value") : ""]
      .some((value) => order.test(label(value)));
  };
  const formElements = (form) =>
    Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form));
  const isCardTarget = (element) => isCardField(element) ||
    element.matches(inputSelector) && element.form instanceof HTMLFormElement &&
    !autocomplete(element).includes("one-time-code") &&
    [...labels(element), attr(element, "placeholder")].some((value) => ambiguousCode.test(label(value))) &&
    formElements(element.form).some(isCardField);
  const ancestors = function* (element) {
    for (let node = element; node instanceof Element;) {
      yield node;
      node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host;
    }
  };

  const target = this instanceof Text ? this.parentElement : this;
  if (!(target instanceof Element) || !target.isConnected) return { target: "missing" };
  if (requireFocused && target.getRootNode().activeElement !== target) return { target: "missing" };

  if (window !== window.top && [location.href, ...Array.from(location.ancestorOrigins)].some(isPaymentUrl)) {
    return { target: "payment" };
  }
  const chain = [...ancestors(target)];
  if (chain.some((node) => isCardTarget(node) || (mode !== "type" && isOrderControl(node, node === target)))) {
    return { target: "payment" };
  }
  if (expected !== undefined && !chain.includes(expected) && !expected.contains(target)) return { target: "missing" };
  if (captchaFrameKind(location.href) !== "passive" && pageHasSecurityCheck(document)) {
    return { target: "security" };
  }
  if (mode !== "type") {
    const form = chain.find((node) => node instanceof HTMLFormElement || node.form instanceof HTMLFormElement);
    const owner = form instanceof HTMLFormElement ? form : form?.form;
    const fields = owner === undefined
      ? [...new Set([target.getRootNode(), document])].flatMap((root) => Array.from(root.querySelectorAll(inputSelector)))
      : formElements(owner);
    const imageSubmits = mode === "submit" && owner !== undefined
      ? Array.from(owner.getRootNode().querySelectorAll('input[type="image" i]')).filter((field) => field.form === owner)
      : [];
    if (fields.some(isCardField) || mode === "submit" && owner !== undefined &&
      [...fields, ...imageSubmits].some((field) => isOrderControl(field))) {
      return { target: "payment" };
    }
  }
  return { target: "allowed" };
}`;
