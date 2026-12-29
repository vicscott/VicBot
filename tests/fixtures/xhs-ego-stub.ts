#!/usr/bin/env bun
/**
 * A synthetic Ego-Lite CLI for the Xiaohongshu reader tests.
 *
 * It executes the exact program the reader would send to `ego-browser nodejs`, but provides a tiny
 * page API and a fixture DOM instead of a browser. No network, profile or real page is involved.
 */

import { appendFileSync, readFileSync } from "node:fs";

interface NodeSpec {
  tag: string;
  id?: string;
  className?: string;
  text?: string;
  attributes?: Record<string, string>;
  children?: NodeSpec[];
  hidden?: boolean;
}

interface Spec {
  finalUrl: string;
  title?: string;
  dom?: NodeSpec;
  ownership?: string;
  ownershipAfterGoto?: string;
  gotoError?: string;
  infoError?: string;
  waitError?: string;
  waitForUrlError?: string;
  evaluateError?: string;
  finishError?: string;
  fail?: string;
}

const specPath = process.env.STUB_SPEC;
if (!specPath) throw new Error("STUB_SPEC is required");
const script = await new Response(Bun.stdin.stream()).text();
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, `\n---PROGRAM---\n${script}`);
const record = (event: string): void => {
  if (process.env.STUB_EVENTS) appendFileSync(process.env.STUB_EVENTS, `${event}\n`);
};
const spec = JSON.parse(readFileSync(specPath, "utf8")) as Spec;
if (spec.fail) {
  process.stderr.write(`${spec.fail}\n`);
  process.exit(3);
}

function matchCompound(element: FakeElement, compound: string): boolean {
  let rest = compound.trim();
  const tag = /^[a-zA-Z][\w-]*/.exec(rest)?.[0];
  if (tag) {
    if (element.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    rest = rest.slice(tag.length);
  }
  const token = /(?:#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\])/g;
  let part: RegExpExecArray | null;
  while ((part = token.exec(rest))) {
    if (part[1] && element.id !== part[1]) return false;
    if (part[2] && !element.className.split(/\s+/).includes(part[2])) return false;
    if (part[3]) {
      const value = element.getAttribute(part[3]);
      const wanted = part[4] ?? part[5] ?? part[6];
      if (value === null) return false;
      if (wanted !== undefined && value !== wanted) return false;
    }
  }
  return true;
}

function matches(element: FakeElement, selector: string): boolean {
  for (const part of selector.split(",")) {
    const pieces = part.trim().split(/\s+/).filter(Boolean);
    if (!pieces.length) continue;
    let cursor: FakeElement | null = element;
    let index = pieces.length - 1;
    if (!cursor || !matchCompound(cursor, pieces[index]!)) continue;
    index -= 1;
    cursor = cursor.parent;
    while (index >= 0 && cursor) {
      if (matchCompound(cursor, pieces[index]!)) index -= 1;
      cursor = cursor.parent;
    }
    if (index < 0) return true;
  }
  return false;
}

class FakeElement {
  tagName: string;
  id: string;
  className: string;
  attributes: Record<string, string>;
  text: string;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  hidden: boolean;

  constructor(node: NodeSpec, parent: FakeElement | null = null) {
    this.tagName = node.tag.toUpperCase();
    this.id = node.id ?? "";
    this.className = node.className ?? "";
    this.attributes = node.attributes ?? {};
    this.text = node.text ?? "";
    this.hidden = node.hidden === true;
    this.parent = parent;
    for (const child of node.children ?? []) this.children.push(new FakeElement(child, this));
  }

  get textContent(): string {
    return [this.text, ...this.children.map((child) => child.textContent)].filter(Boolean).join("");
  }

  get innerText(): string {
    const own = this.text;
    const nested = this.children.map((child) => child.innerText).filter(Boolean).join("\n");
    return [own, nested].filter(Boolean).join("\n");
  }

  getClientRects(): { width: number; height: number }[] {
    return this.hidden ? [] : [{ width: 1, height: 1 }];
  }

  get offsetParent(): object | null {
    return this.hidden ? null : {};
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    if (name === "class") return this.className || null;
    return this.attributes[name] ?? null;
  }

  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) {
      if (matches(node, selector)) return node;
      node = node.parent;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

const body = new FakeElement(spec.dom ?? { tag: "body" });
const location = new URL(spec.finalUrl);
(globalThis as Record<string, unknown>).document = {
  body,
  baseURI: spec.finalUrl,
  title: spec.title ?? "",
  querySelector: (selector: string) => body.querySelector(selector),
  querySelectorAll: (selector: string) => body.querySelectorAll(selector),
};
(globalThis as Record<string, unknown>).location = {
  href: location.href,
  protocol: location.protocol,
  hostname: location.hostname,
  pathname: location.pathname,
};

let ownership = spec.ownership ?? "agent";

const page = {
  goto: async (url: string): Promise<void> => {
    record(`goto:${url}`);
    if (spec.gotoError) throw new Error(spec.gotoError);
    if (spec.ownershipAfterGoto) ownership = spec.ownershipAfterGoto;
  },
  waitForURL: async (target: unknown): Promise<void> => {
    record("waitForURL");
    if (spec.waitForUrlError) throw new Error(spec.waitForUrlError);
    if (typeof target === "function") {
      try {
        (target as (url: URL) => boolean)(new URL(spec.finalUrl));
      } catch {}
    }
  },
  info: async (): Promise<{ url: string; title: string }> => {
    record("info");
    if (spec.infoError) throw new Error(spec.infoError);
    return { url: spec.finalUrl, title: spec.title ?? "" };
  },
  waitForFunction: async (predicate: unknown): Promise<boolean> => {
    record("waitForFunction");
    if (spec.waitError) throw new Error(spec.waitError);
    if (typeof predicate === "function") {
      try {
        (predicate as () => boolean)();
      } catch {}
    }
    return true;
  },
  evaluate: async (fn: unknown, argument: unknown): Promise<unknown> => {
    record("evaluate");
    if (spec.evaluateError) throw new Error(spec.evaluateError);
    if (typeof fn !== "function") throw new Error("evaluate needs a function");
    return (fn as (arg: unknown) => unknown)(argument);
  },
  close: async (): Promise<void> => {
    record("page-close");
  },
};

const task = {
  get ownership(): string {
    return ownership;
  },
  page: (_label: string) => page,
  finish: async ({ keep }: { keep: string[] }): Promise<void> => {
    record(`finish:${keep.length}`);
    if (spec.finishError) throw new Error(spec.finishError);
  },
};

const createTaskSpace = async (name: string): Promise<typeof task> => {
  record(`create:${name}`);
  return task;
};
const useTaskSpace = async (name: string): Promise<typeof task> => {
  record(`use:${name}`);
  return task;
};
const takeOverTaskSpace = async (): Promise<typeof task> => {
  record("takeover");
  return task;
};

try {
  const run = Function(
    "createTaskSpace",
    "useTaskSpace",
    "takeOverTaskSpace",
    "console",
    `return (async () => {\n${script}\n})()`,
  ) as (...args: unknown[]) => Promise<unknown>;
  await run(createTaskSpace, useTaskSpace, takeOverTaskSpace, console);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(3);
}
