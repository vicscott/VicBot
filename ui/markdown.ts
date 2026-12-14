/**
 * Safe DOM-only Markdown renderer. Zero innerHTML: model text can never inject markup.
 * Supports bold, italic, strikethrough, inline/block LaTeX math (offline Unicode/DOM),
 * fenced code blocks with language badge + syntax highlighting + Copy button, nested lists,
 * tables, blockquotes, horizontal rules, links and `#t…` task pointers.
 */

import { t } from "./i18n";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
}

// ── Offline safe LaTeX math renderer (pure DOM nodes, zero external CDN) ──

const TEX_SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ",
  tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  pm: "±", mp: "∓", times: "×", cdot: "·", div: "÷", le: "≤", leq: "≤",
  ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡", sim: "∼",
  propto: "∝", infty: "∞", partial: "∂", nabla: "∇", sum: "∑", prod: "∏",
  int: "∫", iint: "∬", oint: "∮", to: "→", rightarrow: "→", leftarrow: "←",
  Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", iff: "⇔", mapsto: "↦",
  in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
  cup: "∪", cap: "∩", emptyset: "∅", forall: "∀", exists: "∃", neg: "¬",
  land: "∧", lor: "∨", ldots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
  degree: "°", circ: "∘", star: "⋆", bullet: "•", ell: "ℓ", hbar: "ℏ",
  Re: "ℜ", Im: "ℑ", aleph: "ℵ", angle: "∠", perp: "⊥", parallel: "∥",
  quad: "  ", qquad: "    ", ",": " ", ";": " ", "!": "",
};

function readGroup(src: string, start: number): { content: string; end: number } {
  if (src[start] !== "{") return { content: src[start] ?? "", end: Math.min(src.length, start + 1) };
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{" && src[i - 1] !== "\\") depth++;
    else if (src[i] === "}" && src[i - 1] !== "\\") {
      depth--;
      if (depth === 0) return { content: src.slice(start + 1, i), end: i + 1 };
    }
  }
  return { content: src.slice(start + 1), end: src.length };
}

function renderTexFragment(raw: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const src = raw.trim();
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      frag.append(document.createTextNode(buf));
      buf = "";
    }
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      const m = /^\\([A-Za-z]+|[,;!%${}_&# ])/.exec(src.slice(i));
      if (m) {
        const cmd = m[1]!;
        i += m[0].length;
        if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
          flush();
          while (src[i] === " ") i++;
          const num = readGroup(src, i);
          i = num.end;
          while (src[i] === " ") i++;
          const den = readGroup(src, i);
          i = den.end;
          const f = el("span", "math-frac");
          const top = el("span", "math-num");
          top.append(renderTexFragment(num.content));
          const bot = el("span", "math-den");
          bot.append(renderTexFragment(den.content));
          f.append(top, bot);
          frag.append(f);
          continue;
        }
        if (cmd === "sqrt") {
          flush();
          while (src[i] === " ") i++;
          const arg = readGroup(src, i);
          i = arg.end;
          const wrap = el("span", "math-sqrt");
          wrap.append(document.createTextNode("√("), renderTexFragment(arg.content), document.createTextNode(")"));
          frag.append(wrap);
          continue;
        }
        if (cmd === "text" || cmd === "mathrm" || cmd === "mathbf" || cmd === "operatorname" || cmd === "mathit" || cmd === "mathbb") {
          flush();
          while (src[i] === " ") i++;
          const arg = readGroup(src, i);
          i = arg.end;
          const span = el("span", cmd === "mathbf" ? "math-bf" : "math-rm");
          span.textContent = arg.content;
          frag.append(span);
          continue;
        }
        if (cmd === "left" || cmd === "right") continue;
        if (cmd in TEX_SYMBOLS) {
          buf += TEX_SYMBOLS[cmd]!;
          continue;
        }
        if (/^[%${}_&# ]$/.test(cmd)) {
          buf += cmd;
          continue;
        }
        buf += cmd;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "^" || ch === "_") {
      flush();
      const tag = ch === "^" ? "sup" : "sub";
      i++;
      const arg = readGroup(src, i);
      i = arg.end;
      const node = el(tag);
      node.append(renderTexFragment(arg.content));
      frag.append(node);
      continue;
    }
    if (ch === "{" || ch === "}") {
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return frag;
}

// ── Lightweight safe DOM syntax highlighter (no innerHTML) ───────────────

const CODE_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default",
  "delete", "do", "elif", "else", "enum", "except", "export", "extends", "false", "finally",
  "fn", "for", "from", "func", "function", "go", "if", "impl", "import", "in", "interface",
  "is", "lambda", "let", "match", "mut", "new", "nil", "none", "None", "not", "null", "or",
  "package", "pass", "private", "protected", "pub", "public", "raise", "readonly", "return",
  "select", "self", "static", "struct", "super", "switch", "this", "throw", "trait", "true",
  "True", "False", "try", "type", "typeof", "undefined", "use", "var", "void", "where", "while",
  "with", "yield", "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "GROUP", "BY",
  "ORDER", "LIMIT", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE",
  "INDEX", "AND", "OR", "NOT", "AS", "ON", "HAVING", "DISTINCT",
]);

const CODE_TOKEN =
  /(\/\/[^\n]*|#[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

function highlightCode(text: string, lang: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!text || text.length > 40_000) {
    frag.append(document.createTextNode(text));
    return frag;
  }
  const normalized = lang.toLowerCase();
  const hashComment = /^(?:py|python|sh|bash|zsh|shell|yaml|yml|toml|ruby|rb|r|dockerfile|makefile|ini|conf)$/.test(normalized);
  const dashComment = /^(?:sql|postgres|postgresql|sqlite|mysql|lua|haskell)$/.test(normalized);
  let last = 0;
  for (const m of text.matchAll(CODE_TOKEN)) {
    const idx = m.index ?? 0;
    if (idx > last) frag.append(document.createTextNode(text.slice(last, idx)));
    const full = m[0];
    if (m[1]) {
      const isComment =
        full.startsWith("//") ||
        full.startsWith("/*") ||
        (full.startsWith("#") && (hashComment || !normalized)) ||
        (full.startsWith("--") && dashComment);
      if (isComment) {
        const s = el("span", "tok-cm");
        s.textContent = full;
        frag.append(s);
      } else {
        frag.append(document.createTextNode(full));
      }
    } else if (m[2]) {
      const s = el("span", "tok-str");
      s.textContent = full;
      frag.append(s);
    } else if (m[3]) {
      const s = el("span", "tok-num");
      s.textContent = full;
      frag.append(s);
    } else if (m[4] && CODE_KEYWORDS.has(m[4])) {
      const s = el("span", "tok-kw");
      s.textContent = full;
      frag.append(s);
    } else {
      frag.append(document.createTextNode(full));
    }
    last = idx + full.length;
  }
  if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
  return frag;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function displayMathBody(line: string): string | null {
  const match = /^\s*\$\$([\s\S]+?)\$\$\s*(?:…|\.\.\.)?\s*$/.exec(line);
  return match?.[1] ?? null;
}

// ── Linkifying plain text ────────────────────────────────────────────────

/** A label longer than this is a paragraph, not a link. */
const URL_LABEL_MAX = 58;

/**
 * How a long URL is shown.
 *
 * A share link carries its whole payload in the query string: one WeChat article is a single 280-
 * character address that wraps over eight lines and pushes the message it belongs to out of sight.
 * The destination and the tooltip keep every character; only what is printed is shortened, and only
 * when printing it whole would cost more than reading it is worth.
 */
export function linkLabel(url: string): string {
  if (url.length <= URL_LABEL_MAX) return url;
  const bare = url.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
  const cut = bare.search(/[?#]/);
  const base = cut < 0 ? bare : bare.slice(0, cut);
  const head = base.length > URL_LABEL_MAX - 1 ? base.slice(0, URL_LABEL_MAX - 2).replace(/[/.&-]+$/, "") : base;
  return `${head}…`;
}

const BARE_URL = /https?:\/\/[^\s)<>，。；、]+/g;

/**
 * Plain text with its bare URLs made clickable — and readable.
 *
 * A person's own message is not markdown: it is their words, and turning it into markdown would
 * italicise anything between asterisks. Only the addresses are recognised, and everything else stays
 * exactly as typed.
 */
export function linkifyText(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(BARE_URL)) {
    const idx = m.index ?? 0;
    if (idx > last) frag.append(text.slice(last, idx));
    const a = el("a");
    a.href = m[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = linkLabel(m[0]);
    if (a.textContent !== m[0]) a.title = m[0];
    frag.append(a);
    last = idx + m[0].length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

// ── Inline parser ────────────────────────────────────────────────────────

// Order matters: inline code → inline math → bold → strikethrough → italic (*) → italic (_) → md link → task id → bare url
const INLINE =
  /(`[^`\n]+`)|(\$(?!\s)(?:\\\$|[^$\n])+?(?<!\s)\$)|(\*\*[^*\n]+?\*\*)|(~~[^~\n]+?~~)|(\*(?!\s)[^*\n]+?(?<!\s)\*)|((?<![\w\u4e00-\u9fff])_(?!\s)[^_\n]+?(?<!\s)_(?![\w\u4e00-\u9fff]))|(\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))|(#t[0-9a-f]{10})|(https?:\/\/[^\s)<>\]，。；、]+)/g;

function looksLikeCurrency(inner: string): boolean {
  // Skip bare currency numbers like `$5` or `$12.50` unless math operators/commands are present.
  return /^\d[\d,.\s]*(?:k|m|b|usd|cny|rmb)?$/i.test(inner.trim());
}

type TaskLink = ((id: string) => void) & { label?: (id: string) => string };

export function inline(text: string, onTask?: TaskLink): DocumentFragment {
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const idx = m.index ?? 0;
    if (idx > last) frag.append(text.slice(last, idx));
    last = idx + m[0].length;
    if (m[1]) {
      const code = el("code");
      code.textContent = m[1].slice(1, -1);
      frag.append(code);
    } else if (m[2]) {
      const inner = m[2].slice(1, -1);
      if (looksLikeCurrency(inner)) {
        frag.append(document.createTextNode(m[2]));
      } else {
        const span = el("span", "math");
        span.append(renderTexFragment(inner));
        frag.append(span);
      }
    } else if (m[3]) {
      const b = el("strong");
      b.append(inline(m[3].slice(2, -2), onTask));
      frag.append(b);
    } else if (m[4]) {
      const del = el("del");
      del.append(inline(m[4].slice(2, -2), onTask));
      frag.append(del);
    } else if (m[5]) {
      const em = el("em");
      em.append(inline(m[5].slice(1, -1), onTask));
      frag.append(em);
    } else if (m[6]) {
      const em = el("em");
      em.append(inline(m[6].slice(1, -1), onTask));
      frag.append(em);
    } else if (m[7]) {
      const a = el("a");
      a.href = m[8]!;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = m[7].slice(1, m[7].indexOf("]("));
      frag.append(a);
    } else if (m[9]) {
      const a = el("a", "ptr");
      const taskId = m[9].slice(1);
      a.textContent = onTask?.label?.(taskId) ?? m[9];
      if (onTask) a.onclick = () => onTask(taskId);
      frag.append(a);
    } else if (m[10]) {
      const a = el("a");
      a.href = m[10];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = linkLabel(m[10]);
      if (a.textContent !== m[10]) a.title = m[10];
      frag.append(a);
    }
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

export function markdown(text: string, onTask?: (id: string) => void): HTMLElement {
  const root = el("div", "md");
  const lines = text.replace(/\r/g, "").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    // Fenced code block with language badge + syntax highlight + Copy button
    const fence = /^```([^\s`]*)/.exec(line);
    if (fence) {
      const lang = (fence[1] ?? "").trim();
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) body.push(lines[i]!);
      i++;
      const codeStr = body.join("\n");
      const wrap = el("div", "code-wrap");
      const head = el("div", "code-head");
      const badge = el("span", "code-lang");
      badge.textContent = lang || "code";
      const copyBtn = el("button", "small ghost code-copy") as HTMLButtonElement;
      copyBtn.type = "button";
      copyBtn.textContent = t("copy");
      copyBtn.onclick = async (e) => {
        e.stopPropagation();
        const ok = await copyToClipboard(codeStr);
        if (!ok) return;
        copyBtn.textContent = t("copied");
        setTimeout(() => {
          copyBtn.textContent = t("copy");
        }, 1500);
      };
      head.append(badge, copyBtn);
      const pre = el("pre");
      const codeEl = el("code");
      codeEl.append(highlightCode(codeStr, lang));
      pre.append(codeEl);
      wrap.append(head, pre);
      root.append(wrap);
      continue;
    }
    // Block LaTeX math ($$...$$ single-line or multi-line)
    const mathSingle = displayMathBody(line);
    if (mathSingle !== null) {
      const box = el("div", "math-block");
      box.append(renderTexFragment(mathSingle));
      root.append(box);
      i++;
      continue;
    }
    if (/^\s*\$\$\s*$/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*\$\$\s*$/.test(lines[i]!); i++) body.push(lines[i]!);
      i++;
      const box = el("div", "math-block");
      box.append(renderTexFragment(body.join("\n")));
      root.append(box);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const hx = el(`h${Math.min(6, heading[1]!.length + 2)}` as "h3");
      hx.append(inline(heading[2]!, onTask));
      root.append(hx);
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? "")) {
      const table = el("table");
      const head = el("tr");
      for (const c of cells(line)) {
        const th = el("th");
        th.append(inline(c, onTask));
        head.append(th);
      }
      table.append(head);
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]!); i++) {
        const tr = el("tr");
        for (const c of cells(lines[i]!)) {
          const td = el("td");
          td.append(inline(c, onTask));
          tr.append(td);
        }
        table.append(tr);
      }
      const wrap = el("div", "md-table");
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    // Nested-aware lists
    const item = /^(\s*)(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      const rootList = el(item[2] ? "ol" : "ul");
      if (item[2] && item[2] !== "1") (rootList as HTMLOListElement).start = Number(item[2]);
      const stack: { indent: number; list: HTMLUListElement | HTMLOListElement }[] = [{ indent: item[1]!.length, list: rootList }];
      while (i < lines.length) {
        const m = /^(\s*)(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(lines[i]!);
        if (!m) break;
        const indent = m[1]!.length;
        const ordered = Boolean(m[2]);
        while (stack.length > 1 && indent < stack.at(-1)!.indent) stack.pop();
        if (indent > stack.at(-1)!.indent && stack.at(-1)!.list.lastElementChild) {
          const sub = el(ordered ? "ol" : "ul");
          if (m[2] && m[2] !== "1") (sub as HTMLOListElement).start = Number(m[2]);
          stack.at(-1)!.list.lastElementChild!.append(sub);
          stack.push({ indent, list: sub });
        }
        const li = el("li");
        li.append(inline(m[3]!, onTask));
        stack.at(-1)!.list.append(li);
        i++;
      }
      root.append(rootList);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = el("blockquote");
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) body.push(lines[i]!.replace(/^\s*>\s?/, ""));
      quote.append(inline(body.join(" "), onTask));
      root.append(quote);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      root.append(el("hr"));
      i++;
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length; i++) {
      const l = lines[i]!;
      if (
        !l.trim() ||
        /^(```|#{1,6}\s|\s*>|\s*(?:[-*+]|\d+[.)])\s)/.test(l) ||
        displayMathBody(l) !== null ||
        /^\s*\$\$\s*$/.test(l) ||
        (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? ""))
      ) {
        break;
      }
      para.push(l);
    }
    const p = el("p");
    para.forEach((l, n) => {
      if (n) p.append(el("br"));
      p.append(inline(l, onTask));
    });
    root.append(p);
  }
  return root;
}
