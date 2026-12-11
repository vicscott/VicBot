import type { RawElement } from "./browser";

/**
 * The page capture shared by every browser engine.
 *
 * It runs inside a page, so it must not close over anything from this module: the Playwright adapter
 * hands the function to `frame.evaluate`, and the ego adapter ships `CAPTURE_SOURCE` into the page.
 * `doc` and `base` let one caller capture a main document plus same-origin frames with refs that stay
 * unique across all of them; the defaults keep a single-document capture unchanged.
 *
 * It marks interactive elements with `data-vicbot-ref`, which is what makes a ref usable by the next
 * action. Values of password fields are deliberately never read.
 */
export interface Captured {
  text: string;
  elements: RawElement[];
  truncated: boolean;
}

function capture(doc: Document = document, base = 0): Captured {
  const win = doc.defaultView;
  if (!win) return { text: "", elements: [], truncated: false };
  // A snapshot invalidates every earlier ref in this document; stale marks on elements the newer
  // capture left out would otherwise answer an old ref with the wrong element.
  for (const old of Array.from(doc.querySelectorAll("[data-vicbot-ref]"))) old.removeAttribute("data-vicbot-ref");
  const SELECTOR = [
    "a[href]",
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
  ].join(",");
  const clean = (value: string | null | undefined, max = 120): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const labelOf = (el: Element): string => {
    const isChoice = el.tagName === "INPUT" && ((el as HTMLInputElement).type === "checkbox" || (el as HTMLInputElement).type === "radio");
    const ownLabel = (): string => {
      if (el.id) {
        const labelled = doc.querySelector(`label[for="${win.CSS.escape(el.id)}"]`);
        if (labelled) return clean(labelled.textContent);
      }
      const wrapped = el.closest("label");
      if (wrapped) return clean(wrapped.textContent);
      if (isChoice) {
        const next = el.nextElementSibling;
        if (next) {
          const t = clean(next.textContent);
          if (t) return t;
        }
        const parent = el.parentElement;
        if (parent) {
          const t = clean(parent.textContent);
          if (t && t.length <= 100) return t;
        }
      }
      return "";
    };
    const aria = clean(el.getAttribute("aria-label"));
    const by = el.getAttribute("aria-labelledby");
    const byText = by
      ? clean(
          by
            .split(/\s+/)
            .map((id) => doc.getElementById(id)?.textContent ?? "")
            .join(" "),
        )
      : "";
    if (isChoice) {
      // On survey/DUA platforms like REDCap, aria-labelledby often points to the shared question header
      // while the actual option text ("First application", "Renewal") lives in <label> or next sibling.
      // Put the option label first so truncation never hides which checkbox/radio is which.
      const choiceText = ownLabel();
      if (choiceText && byText && !byText.toLowerCase().includes(choiceText.toLowerCase())) {
        return clean(`${choiceText} — ${byText}`);
      }
      if (choiceText) return choiceText;
      if (aria) return aria;
      if (byText) return byText;
      return clean(el.getAttribute("value") || el.getAttribute("name") || "");
    }
    if (aria) return aria;
    if (byText) return byText;
    const explicit = ownLabel();
    if (explicit) return explicit;
    const own = clean((el as HTMLElement).innerText || el.textContent);
    if (own) return own;
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "");
  };
  const visible = (el: Element): boolean => {
    if (el.closest("[hidden]")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = win.getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05;
  };
  const PAYMENT = /(^|\s)cc-(number|name|csc|exp|exp-month|exp-year|type)(\s|$)|card ?number|cc[-_ ]?(num|number|no)\b|cvc\b|cvv\b|security code|expiry|expiration|billing zip/i;
  // The daemon never reads an input's value; it only records whether the field is filled. A password
  // or payment field is marked so the action layer can refuse to type into it.
  const sensitiveOf = (el: HTMLElement, input: HTMLInputElement | null): RawElement["sensitive"] => {
    if (input?.type === "password") return "password";
    const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
    const hint = `${el.getAttribute("name") ?? ""} ${el.id} ${el.getAttribute("placeholder") ?? ""}`;
    return PAYMENT.test(autocomplete) || PAYMENT.test(hint) ? "payment" : null;
  };
  const found = Array.from(doc.querySelectorAll(SELECTOR)).filter(
    (el): el is HTMLElement => el.namespaceURI === "http://www.w3.org/1999/xhtml" && visible(el) && !(el.tagName === "INPUT" && (el as HTMLInputElement).type === "hidden"),
  );
  // Prioritize form controls and buttons over navigation links when a portal page has >120 controls
  // so submit buttons and required inputs at the bottom of long DUA/registration forms are never cut off.
  const isFormControl = (el: HTMLElement): boolean => {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button") return true;
    const role = el.getAttribute("role");
    return role === "button" || role === "checkbox" || role === "radio" || role === "switch";
  };
  let kept = found;
  if (found.length > 120) {
    const controls = found.filter(isFormControl);
    const others = found.filter((el) => !isFormControl(el));
    const budget = Math.max(0, 120 - controls.length);
    const picked = new Set<HTMLElement>([...controls.slice(0, 120), ...others.slice(0, budget)]);
    kept = found.filter((el) => picked.has(el));
  }
  kept.forEach((el, index) => el.setAttribute("data-vicbot-ref", `e${base + index}`));
  const elements: RawElement[] = kept.map((el, index) => {
    const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" ? (el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) : null;
    const input = el.tagName === "INPUT" ? (el as HTMLInputElement) : null;
    const isChoice = input !== null && (input.type === "checkbox" || input.type === "radio");
    const select = el.tagName === "SELECT" ? (el as HTMLSelectElement) : null;
    const selectOptions = select
      ? Array.from(select.options)
          .map((o) => clean(o.textContent || o.label || o.value, 48))
          .filter(Boolean)
      : undefined;
    const selectedOption = select && select.selectedIndex >= 0 ? clean(select.options[select.selectedIndex]?.textContent || select.value, 60) || null : null;
    return {
      index: base + index,
      tag: el.tagName.toLowerCase(),
      type: field ? el.getAttribute("type") || el.tagName.toLowerCase() : null,
      label: labelOf(el),
      text: clean(el.innerText || el.textContent, 160),
      href: el.tagName === "A" ? el.getAttribute("href") : null,
      placeholder: field ? el.getAttribute("placeholder") : null,
      filled: field && !isChoice ? field.value.length > 0 : false,
      sensitive: sensitiveOf(el, input),
      disabled: (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true",
      checked: isChoice ? input.checked : null,
      required: field ? field.required || el.getAttribute("aria-required") === "true" : false,
      ...(select ? { selected: selectedOption, options: selectOptions?.slice(0, 12), optionCount: select.options.length } : {}),
    };
  });
  const bodyText = (doc.body?.innerText || doc.documentElement?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return { text: bodyText.slice(0, 40_000), elements, truncated: found.length > elements.length };
}

export { capture };

/** Self-contained source for engines that evaluate a string inside the page (ego lite). */
export const CAPTURE_SOURCE = capture.toString();
