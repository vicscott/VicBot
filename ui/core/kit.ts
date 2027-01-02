import "./kit.css";
import { ApiError } from "./connection";
import { uuid } from './uuid';
import { button, errorText, h, iconButton, swap, toast, tr, type IconName, type Kid } from "./dom";
import type { View } from "./feature";

/** Runs the work behind one control: no second press meanwhile, and a failure is said out loud. */
export async function during(control: HTMLElement, work: () => unknown): Promise<void> {
  const held = control.contains(document.activeElement);
  control.inert = true;
  control.ariaBusy = "true";
  try {
    await work();
  } catch (err) {
    toast(problemText(err));
  } finally {
    control.inert = false;
    control.ariaBusy = null;
    if (held && document.activeElement === document.body) control.focus({ preventScroll: true });
  }
}

export function action(cls: string, label: string, work: () => unknown, glyph?: IconName): HTMLButtonElement {
  const node = button(cls, label, () => void during(node, work), glyph);
  return node;
}

/** The second press is the confirmation, so nothing hard to undo hangs on one stray tap. */
export function confirmed(cls: string, label: string, ask: string, work: () => unknown, glyph?: IconName): HTMLButtonElement {
  const node = button(cls, label, () => {
    const words = node.querySelector("span")!;
    const armed = node.dataset.armed;
    delete node.dataset.armed;
    words.textContent = label;
    if (armed) return void during(node, work);
    node.dataset.armed = "1";
    words.textContent = ask;
    setTimeout(() => {
      delete node.dataset.armed;
      words.textContent = label;
    }, 5000);
  }, glyph);
  return node;
}

/** A missing route means the page is newer than the daemon, not that there is nothing to show. */
export const problemText = (err: unknown): string =>
  err instanceof ApiError && err.status === 404 ? tr("主机上的 VicBot 版本较旧，还没有这个功能。更新主机后再打开。", "The host runs an older VicBot without this feature. Update the host, then open it again.") : errorText(err);

/** A titled block of lines. */
export function group(title: string, hint: string, ...kids: Kid[]): HTMLElement {
  return h("section", "group", title !== "" && h("h3", "", title), hint !== "" && h("p", "hint", hint), ...kids);
}

/** One line: what it is, what state it is in, and what can be done about it. */
export function line(title: Kid, note: Kid, ...controls: Kid[]): HTMLElement {
  const some = controls.some((kid) => kid instanceof Node);
  return h("li", "line", h("div", "", h("strong", "", title), note && h("p", "", note)), some && h("div", "line-tools", ...controls));
}

export const lines = (...kids: Kid[]): HTMLElement => h("ul", "lines", ...kids);

/** Only a web address may become a link; anything else stays text. */
export function outside(url: string | null | undefined, label: Kid): HTMLElement {
  if (!url || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return h("span", "", label);
  return Object.assign(h("a", "", label), { href: url, target: "_blank", rel: "noopener noreferrer" });
}

export function toggle(label: string, on: boolean, set: (on: boolean) => unknown): HTMLButtonElement {
  const node = h("button", "toggle", h("i"));
  node.type = "button";
  node.role = "switch";
  node.ariaChecked = String(on);
  node.ariaLabel = label;
  node.onclick = () => void during(node, () => set(node.ariaChecked !== "true"));
  return node;
}

export function select<T extends string>(label: string, options: [T, string][], value: T, set: (value: T) => unknown): HTMLSelectElement {
  const node = h("select", "field", ...options.map(([key, text]) => new Option(text, key, false, key === value)));
  node.ariaLabel = label;
  // The old choice comes back when the host refuses the new one.
  node.onchange = () => {
    const next = node.value as T;
    node.value = value;
    void during(node, async () => {
      await set(next);
      node.value = value = next;
    });
  };
  return node;
}

export function choice<T extends string>(name: string, label: string, options: [T, string][], current: T, pick: (value: T) => void): HTMLElement {
  return h(
    "fieldset",
    "choice",
    h("legend", "", label),
    h(
      "div",
      "choice-track",
      ...options.map(([value, text]) => {
        const input = h("input");
        input.type = "radio";
        input.name = name;
        input.checked = value === current;
        input.onchange = () => pick(value);
        return h("label", "", input, h("span", "", text));
      }),
    ),
  );
}

export interface Field {
  name: string;
  label: string;
  hint?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  optional?: boolean;
  /** Fixed answers make it a list to pick from. */
  options?: [string, string][];
  /** More than one row makes it a text area. */
  rows?: number;
  maxLength?: number;
  autocomplete?: string;
  /** Shown, sent and required only while this holds. */
  when?(values: Record<string, string>): boolean;
}

/**
 * Fields in, values out. Nothing is lost while the host has not accepted it, and a secret never stays
 * on screen after it has.
 */
export function form(fields: Field[], submit: string, send: (values: Record<string, string>) => unknown, ...extra: Kid[]): HTMLFormElement {
  const problem = h("p", "form-error");
  problem.role = "alert";
  const go = button("primary", submit, () => {});
  go.type = "submit";
  const inputs = fields.map((field) => {
    const input = field.options ? h("select", "field", ...field.options.map(([value, text]) => new Option(text, value, false, value === field.value))) : field.rows ? h("textarea", "field") : h("input", "field");
    input.name = field.name;
    if (!field.options) input.value = field.value ?? "";
    if (input instanceof HTMLTextAreaElement) input.rows = field.rows!;
    if (input instanceof HTMLInputElement) input.type = field.type ?? "text";
    if (!(input instanceof HTMLSelectElement)) {
      if (field.placeholder) input.placeholder = field.placeholder;
      if (field.maxLength) input.maxLength = field.maxLength;
    }
    // A saved login of the person's own must not be offered for, or replaced by, a service key.
    input.autocomplete = (field.autocomplete ?? (field.type === "password" ? "off" : "")) as AutoFill;
    return { field, input, row: h("label", "", h("span", "", field.label, field.optional && h("small", "", tr("可选", "Optional"))), input, field.hint && h("small", "hint", field.hint)) };
  });
  const node = h("form", "form", ...inputs.map(({ row }) => row), problem, h("footer", "", ...extra, go));
  const values = () => Object.fromEntries([...new FormData(node)].map(([name, value]) => [name, String(value).trim()]));
  const fit = () => {
    for (const { field, input } of inputs) input.disabled = false;
    const now = values();
    for (const { field, input, row } of inputs) {
      const shown = field.when?.(now) ?? true;
      row.hidden = !shown;
      input.disabled = !shown;
      input.required = shown && !field.optional;
    }
  };
  fit();
  node.oninput = fit;
  node.onsubmit = async (event) => {
    event.preventDefault();
    problem.textContent = "";
    node.inert = true;
    try {
      await send(values());
      for (const { input } of inputs) if (input.type === "password") input.value = "";
    } catch (err) {
      problem.textContent = problemText(err);
    } finally {
      node.inert = false;
    }
  };
  return node;
}

export interface Loaded extends View {
  reload(): Promise<void>;
}

/** Fetch, draw, and draw again after a change. What is on screen stays until something newer arrives. */
export function loaded<T>(host: HTMLElement, get: () => Promise<T>, draw: (value: T) => Kid | Kid[]): Loaded {
  let alive = true;
  let turn = 0;
  let shown = false;
  const reload = async () => {
    const mine = ++turn;
    try {
      const value = await get();
      if (!alive || mine !== turn) return;
      swap(host, ...[draw(value)].flat());
      shown = true;
    } catch (err) {
      if (!alive || mine !== turn) return;
      if (shown) return toast(problemText(err));
      swap(host, h("div", "empty", h("p", "", problemText(err)), action("", tr("重试", "Try again"), reload, "retry")));
    }
  };
  host.append(h("i", "ember"));
  void reload();
  return { reload, destroy: () => void (alive = false) };
}

/** Hands a file to the browser, under a name a file system accepts. */
export function save(name: string, data: Blob): void {
  const link = Object.assign(h("a"), { href: URL.createObjectURL(data), download: name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-") });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** A window over the page. It closes on Escape, on a press outside, or by its own button. */
export function dialog(title: string, ...body: Kid[]): HTMLDialogElement {
  const heading = h("h2", "", title);
  heading.id = `d${uuid()}`;
  const node = h("dialog", "sheet", h("div", "sheet-body", h("header", "bar", heading, iconButton("close", tr("关闭", "Close"), () => node.close())), ...body));
  node.setAttribute("aria-labelledby", heading.id);
  // A handler that returns false cancels the press, and with it a submit button inside.
  node.onclick = (event) => {
    if (event.target === node) node.close();
  };
  node.addEventListener("close", () => node.remove());
  document.body.append(node);
  node.showModal();
  return node;
}

/** A question the work cannot go on without. Closing the window means no. */
export const ask = (title: string, text: string, yes: string): Promise<boolean> =>
  new Promise((resolve) => {
    const node = dialog(title, h("p", "", text), h("footer", "", button("", tr("取消", "Cancel"), () => node.close()), button("primary", yes, () => (resolve(true), node.close()))));
    node.addEventListener("close", () => resolve(false));
  });
