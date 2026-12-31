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

// Order matters: escaped char → inline code → inline math → bold+italic → bold → strikethrough → italic (*) → italic (_) → md link → task id → bare url
const INLINE =
  /\\([\\`*_{}[\]()#+\-.!|>~])|(`[^`\n]+`)|(\$(?!\s)(?:\\\$|[^$\n])+?(?<!\s)\$)|(\*\*\*[^*\n]+?\*\*\*|___[^_\n]+?___)|(\*\*[^*\n]+?\*\*|(?<![\w\u4e00-\u9fff])__[^_\n]+?__(?![\w\u4e00-\u9fff]))|(~~[^~\n]+?~~)|(\*(?!\s)[^*\n]+?(?<!\s)\*)|((?<![\w\u4e00-\u9fff])_(?!\s)[^_\n]+?(?<!\s)_(?![\w\u4e00-\u9fff]))|(\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\))|(#t[0-9a-f]{10})|(https?:\/\/[^\s)<>\]，。；、]+)/g;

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
      frag.append(document.createTextNode(m[1]));
    } else if (m[2]) {
      const code = el("code");
      code.textContent = m[2].slice(1, -1);
      frag.append(code);
    } else if (m[3]) {
      const inner = m[3].slice(1, -1);
      if (looksLikeCurrency(inner)) {
        frag.append(document.createTextNode(m[3]));
      } else {
        const span = el("span", "math");
        span.append(renderTexFragment(inner));
        frag.append(span);
      }
    } else if (m[4]) {
      const b = el("strong");
      const em = el("em");
      em.append(inline(m[4].slice(3, -3), onTask));
      b.append(em);
      frag.append(b);
    } else if (m[5]) {
      const b = el("strong");
      b.append(inline(m[5].slice(2, -2), onTask));
      frag.append(b);
    } else if (m[6]) {
      const del = el("del");
      del.append(inline(m[6].slice(2, -2), onTask));
      frag.append(del);
    } else if (m[7]) {
      const em = el("em");
      em.append(inline(m[7].slice(1, -1), onTask));
      frag.append(em);
    } else if (m[8]) {
      const em = el("em");
      em.append(inline(m[8].slice(1, -1), onTask));
      frag.append(em);
    } else if (m[9]) {
      const a = el("a");
      a.href = m[11]!;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.append(inline(m[10]!, onTask));
      frag.append(a);
    } else if (m[12]) {
      const a = el("a", "ptr");
      const taskId = m[12].slice(1);
      a.textContent = onTask?.label?.(taskId) ?? m[12];
      if (onTask) a.onclick = () => onTask(taskId);
      frag.append(a);
    } else if (m[13]) {
      const a = el("a");
      a.href = m[13];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = linkLabel(m[13]);
      if (a.textContent !== m[13]) a.title = m[13];
      frag.append(a);
    }
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{2,}:?\s*\|\s*$/;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const out: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function isTableStart(header: string, sep: string | undefined): boolean {
  if (!sep || !header.includes("|")) return false;
  if (!TABLE_SEP.test(sep)) return false;
  return splitTableRow(header).length > 0;
}

function parseAlignments(sep: string): ("left" | "center" | "right" | "")[] {
  return splitTableRow(sep).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  });
}

function looksNumeric(text: string): boolean {
  return /^[+-]?[$€£¥]?\d[\d,.]*(?:\s*(?:%|ms|s|min|h|k|m|b|x|×| tokens?| chars?| USD| CNY| RMB))?$/i.test(text.trim());
}

export function markdown(text: string, onTask?: TaskLink): HTMLElement {
  const root = el("div", "md");
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    // Fenced code block (``` or ~~~) with language badge + syntax highlight + Copy button
    const fence = /^\s{0,3}(`{3,}|~{3,})([^\s`~]*)\s*$/.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const closeRe = new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`);
      const lang = (fence[2] ?? "").trim();
      const body: string[] = [];
      for (i++; i < lines.length && !closeRe.test(lines[i]!); i++) body.push(lines[i]!);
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
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const tag = `h${Math.min(6, level + 1)}` as "h2" | "h3" | "h4" | "h5" | "h6";
      const hx = el(tag, `md-h${level}`);
      hx.append(inline(heading[2]!, onTask));
      root.append(hx);
      i++;
      continue;
    }
    if (isTableStart(line, lines[i + 1])) {
      const aligns = parseAlignments(lines[i + 1]!);
      const headers = splitTableRow(line);
      const table = el("table");
      const thead = el("thead");
      const headRow = el("tr");
      headers.forEach((c, col) => {
        const th = el("th");
        const align = aligns[col];
        if (align) th.dataset.align = align;
        th.append(inline(c, onTask));
        headRow.append(th);
      });
      thead.append(headRow);
      table.append(thead);
      const tbody = el("tbody");
      for (i += 2; i < lines.length; i++) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        const rowCells = splitTableRow(rowLine);
        const trEl = el("tr");
        const cols = Math.max(headers.length, rowCells.length);
        for (let col = 0; col < cols; col++) {
          const textCell = rowCells[col] ?? "";
          const td = el("td");
          const align = aligns[col];
          if (align) td.dataset.align = align;
          if (looksNumeric(textCell)) td.classList.add("md-num");
          td.append(inline(textCell, onTask));
          trEl.append(td);
        }
        tbody.append(trEl);
      }
      table.append(tbody);
      const wrap = el("div", "md-table");
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      root.append(el("hr"));
      i++;
      continue;
    }
    // Nested-aware lists + GFM task checklists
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
        const currentList = stack.at(-1)!.list;
        const li = el("li");
        const taskCheck = !ordered ? /^\[([ xX])\]\s+(.*)$/.exec(m[3]!) : null;
        if (taskCheck) {
          const checked = taskCheck[1]!.toLowerCase() === "x";
          currentList.classList.add("md-task-list");
          li.classList.add("md-task-item");
          const box = el("span", checked ? "md-check checked" : "md-check");
          box.setAttribute("aria-hidden", "true");
          box.textContent = checked ? "✓" : "";
          const sr = el("span", "sr");
          sr.textContent = checked ? "[x] " : "[ ] ";
          const body = el("span", "md-task-text");
          body.append(sr, inline(taskCheck[2]!, onTask));
          li.append(box, body);
        } else {
          li.append(inline(m[3]!, onTask));
        }
        currentList.append(li);
        i++;
      }
      root.append(rootList);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = el("blockquote");
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) body.push(lines[i]!.replace(/^\s*>\s?/, ""));
      const inner = markdown(body.join("\n"), onTask);
      while (inner.firstChild) quote.append(inner.firstChild);
      root.append(quote);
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
        /^\s{0,3}(?:`{3,}|~{3,}|#{1,6}\s|>|(?:[-*+]|\d+[.)])\s|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(l) ||
        displayMathBody(l) !== null ||
        /^\s*\$\$\s*$/.test(l) ||
        isTableStart(l, lines[i + 1])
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
