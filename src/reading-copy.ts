import type { ClaimRef, EvidenceBundle, EvidenceCheck, SourceRef } from "./types";

/**
 * A self-contained, print-ready HTML reading copy of an evidence bundle.
 *
 * Every value comes from the record, so it is treated as untrusted text: escape first, then allow
 * only a small Markdown subset. Links must parse as HTTP(S); raw HTML is never passed through. The
 * document has no scripts, images or external assets, and a CSP meta tag backs that up. This is a
 * reading copy, not a generated PDF: the browser's print command makes the PDF, if the person wants
 * one. It fetches nothing and proves nothing about the answer or its sources.
 */

const MAX_PROSE_CHARS = 200_000;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))|(https?:\/\/[^\s<>"'`\]，。；、]+)/g;

const clean = (value: unknown): string => String(value ?? "").replace(/\r\n?/g, "\n").replace(CONTROL, " ");

/** Escape text and attributes. This is the only way record content reaches the output. */
function esc(value: unknown): string {
  return clean(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A URL is linkable only when it parses as HTTP(S); everything else stays text. */
function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function link(raw: string, label?: string): string {
  const href = safeHref(raw);
  if (!href) return esc(label ?? raw);
  return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label ?? raw)}</a>`;
}

/** Render a small inline Markdown subset. Raw HTML is escaped, never interpreted. */
function inline(raw: string): string {
  const source = clean(raw);
  let out = "";
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    const index = match.index ?? 0;
    out += esc(source.slice(last, index));
    last = index + match[0].length;
    if (match[1]) {
      out += `<code>${esc(match[1].slice(1, -1))}</code>`;
    } else if (match[2]) {
      out += `<strong>${inline(match[2].slice(2, -2))}</strong>`;
    } else if (match[3]) {
      const label = match[3].slice(1, match[3].indexOf("]("));
      const href = match[4]!;
      const safe = safeHref(href);
      out += safe
        ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`
        : `${esc(label)} (${esc(href)})`;
    } else if (match[5]) {
      out += link(match[5]);
    }
  }
  out += esc(source.slice(last));
  return out;
}

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());

function isTableStart(lines: string[], i: number): boolean {
  return /^\s*\|.*\|\s*$/.test(lines[i] ?? "") && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? "");
}

/** Render a block Markdown subset. Unlike inline(), this emits only the tags below. */
function blocks(raw: string): string {
  const source = clean(raw);
  if (!source.trim()) return "";
  const lines = source.split("\n");
  let out = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) body.push(lines[i]!);
      i += 1;
      out += `<pre><code>${esc(body.join("\n"))}</code></pre>\n`;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(6, heading[1]!.length + 1);
      out += `<h${level}>${inline(heading[2]!)}</h${level}>\n`;
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = cells(line);
      out += "<div class=\"table-wrap\"><table><thead><tr>";
      for (const cell of head) out += `<th>${inline(cell)}</th>`;
      out += "</tr></thead><tbody>";
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]!); i++) {
        out += "<tr>";
        for (const cell of cells(lines[i]!)) out += `<td>${inline(cell)}</td>`;
        out += "</tr>";
      }
      out += "</tbody></table></div>\n";
      continue;
    }
    const item = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      const ordered = !!item[1];
      const start = item[1] && item[1] !== "1" ? ` start="${Number(item[1])}"` : "";
      out += ordered ? `<ol${start}>` : "<ul>";
      while (i < lines.length) {
        const entry = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]!);
        if (!entry) break;
        out += `<li>${inline(entry[1]!)}</li>`;
        i += 1;
      }
      out += ordered ? "</ol>\n" : "</ul>\n";
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) quote.push(lines[i]!.replace(/^\s*>\s?/, ""));
      out += `<blockquote><p>${quote.map(inline).join("<br>\n")}</p></blockquote>\n`;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      out += "<hr>\n";
      i += 1;
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const paragraph: string[] = [];
    for (; i < lines.length; i++) {
      const next = lines[i]!;
      if (!next.trim() || /^(```|#{1,6}\s|\s*>|\s*(?:[-*+]|\d+[.)])\s)/.test(next) || isTableStart(lines, i)) break;
      paragraph.push(next);
    }
    out += `<p>${paragraph.map(inline).join("<br>\n")}</p>\n`;
  }
  return out;
}

function prose(raw: string): { html: string; cut: number } {
  const source = clean(raw);
  if (source.length <= MAX_PROSE_CHARS) return { html: blocks(source), cut: 0 };
  const kept = source.slice(0, MAX_PROSE_CHARS);
  return { html: `${blocks(kept)}\n<p class="muted">The rest of this text was cut from the reading copy; the full record is in the JSON bundle.</p>`, cut: source.length - MAX_PROSE_CHARS };
}

const iso = (ts: number | null): string => (ts === null ? "not recorded" : new Date(ts).toISOString());

function badges(items: string[]): string {
  return items.filter(Boolean).map((item) => `<span class="badge">${esc(item)}</span>`).join(" ");
}

function claimHtml(claim: ClaimRef): string {
  const status = claim.noChange ? "no change (not counted)" : claim.cited ? "cited" : "uncited";
  const classes = `claim ${claim.cited ? "cited" : "uncited"}${claim.noChange ? " no-change" : ""}`;
  const why = !claim.cited && claim.reason ? `<p class="why">${esc(claim.reason)}</p>` : "";
  const sources = claim.sources.length
    ? `<p class="claim-sources">Sources: ${claim.sources.map((url) => link(url)).join(", ")}</p>`
    : "";
  return `<li class="${classes}">
<p>${inline(claim.text)}</p>
<p class="badges"><span class="badge ${claim.cited || claim.noChange ? "ok" : "bad"}">${esc(status)}</span>${claim.via ? `<span class="badge">via ${esc(claim.via)}</span>` : ""}</p>
${sources}${why}</li>`;
}

function sourceHtml(source: SourceRef): string {
  const title = source.title ? inline(source.title) : `<span class="muted">Untitled source</span>`;
  const url = source.partial
    ? `<span class="url truncated">${esc(source.url)}</span> <span class="badge bad">truncated in the record; not linkable</span>`
    : `<span class="url">${link(source.url)}</span>`;
  const flags = badges([
    ...(source.reported ? [`reported fetched by ${source.reportedBy.join(", ") || "the harness"} (unverified)`] : []),
    ...(source.cited ? ["cited in an answer"] : []),
    ...(source.consulted ? [`seen in a tool input${source.tools.length ? ` via ${source.tools.join(", ")}` : ""}`] : []),
  ]);
  const reports = source.reports
    .map((report) => {
      const meta = [
        report.accessedAt ? `claimed access ${iso(report.accessedAt)}` : "no access time claimed",
        report.tool ? `via ${report.tool}` : null,
        report.harness ? `by ${report.harness}` : null,
        `recorded ${iso(report.at)}`,
      ]
        .filter(Boolean)
        .join(" · ");
      return `<div class="report"><p class="meta">Report: ${esc(meta)}</p>${report.span ? `<blockquote>${esc(report.span)}</blockquote>` : ""}</div>`;
    })
    .join("");
  return `<li class="source">
<p class="source-title">${title}</p>
<p>${url}</p>
<p class="badges">${flags}</p>
<p class="meta">${source.partial ? "No exportable citation key" : `Citation key ${esc(source.citationKey)}`} · first seen ${esc(iso(source.firstSeen))} · in ${source.taskIds.map((id) => `#${esc(id)}`).join(", ") || "no recorded task"}</p>
${reports}</li>`;
}

function checkHtml(check: EvidenceCheck): string {
  const reviewer = check.reviewerHarness
    ? ` · reviewer ${esc(check.reviewerHarness)}${check.independent === true ? " (independent)" : check.independent === false ? " (same harness)" : ""}`
    : "";
  return `<li class="check"><p><span class="badge ${check.ok ? "ok" : "bad"}">${check.ok ? "pass" : "fail"}</span> <strong>${esc(check.kind)}</strong> <span class="muted">attempt ${check.attempt} · ${esc(iso(check.ts))}${reviewer}</span></p><p>${esc(check.detail)}</p></li>`;
}

const STYLE = `
:root{color-scheme:light dark;--ink:#1c1c1e;--muted:#6b6b70;--line:#d9d9de;--panel:#f7f7f9;--accent:#0b57d0;--ok:#1e6b3a;--bad:#b3261e}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0 auto;padding:2.5rem 1.25rem 4rem;max-width:54rem;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans",sans-serif;color:var(--ink);background:#fff}
h1{font-size:2rem;line-height:1.2;margin:.2rem 0 .6rem}
h2{font-size:1.3rem;margin:2.4rem 0 .7rem;padding-bottom:.3rem;border-bottom:1px solid var(--line)}
h3,h4,h5,h6{line-height:1.3;margin:1.4rem 0 .5rem}
p{margin:.55rem 0}
a{color:var(--accent);text-decoration:none;overflow-wrap:anywhere}
a:hover{text-decoration:underline}
code{background:var(--panel);padding:.1em .3em;border-radius:.25rem;font-size:.92em}
pre{background:var(--panel);padding:.9rem 1rem;border-radius:.4rem;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere}
pre code{padding:0;background:none}
blockquote{margin:.7rem 0;padding:.2rem 0 .2rem .9rem;border-left:3px solid var(--line);color:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:.92rem}
th,td{text-align:left;vertical-align:top;border-bottom:1px solid var(--line);padding:.35rem .5rem}
th{font-size:.8rem;text-transform:uppercase;letter-spacing:.03em;color:var(--muted)}
.table-wrap{overflow-x:auto;margin:.8rem 0}
.eyebrow{font-size:.78rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0}
.meta,.muted{color:var(--muted);font-size:.9rem}
.print-hint{background:var(--panel);border:1px solid var(--line);border-radius:.4rem;padding:.7rem .9rem;margin:1.2rem 0}
.disclaimer{border-left:3px solid var(--accent);padding:.2rem 0 .2rem 1rem;margin:1.2rem 0;font-size:.94rem}
.badges{display:flex;flex-wrap:wrap;gap:.3rem;align-items:center;margin:.4rem 0}
.badge{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:.05rem .5rem;font-size:.76rem;color:var(--muted);background:var(--panel)}
.badge.ok{color:var(--ok);border-color:currentColor}
.badge.bad{color:var(--bad);border-color:currentColor}
.claims,.sources,.checks{list-style:none;padding:0;margin:0}
.claim,.source,.check{border:1px solid var(--line);border-radius:.45rem;padding:.75rem .9rem;margin:.6rem 0;break-inside:avoid}
.claim.uncited{border-left:3px solid var(--bad)}
.claim.cited{border-left:3px solid var(--ok)}
.claim.no-change{border-left-color:var(--line)}
.why,.claim-sources{font-size:.9rem;color:var(--muted)}
.url{overflow-wrap:anywhere}
.url.truncated{word-break:break-all}
.source-title{font-weight:600;margin-bottom:.15rem}
.report{margin-top:.5rem;padding-top:.5rem;border-top:1px dashed var(--line)}
.report blockquote{font-size:.9rem}
.tasks td,.tasks th{font-size:.85rem}
footer{margin-top:3rem;padding-top:1rem;border-top:1px solid var(--line);color:var(--muted);font-size:.85rem}
@media(prefers-color-scheme:dark){:root{--ink:#f2f2f7;--muted:#a1a1a6;--line:#3a3a3c;--panel:#2c2c2e;--accent:#8ab4f8;--ok:#81c995;--bad:#ff8a80}body{background:#111}}
@media print{@page{margin:18mm}:root{--ink:#000;--muted:#333;--line:#999;--panel:#f2f2f2;--accent:#000;--ok:#000;--bad:#000}body{max-width:none;padding:0;font-size:10.5pt;color:#000;background:#fff}h2{break-after:avoid}.print-hint{display:none}a{color:#000;text-decoration:none}.claim,.source,.check{break-inside:avoid}footer{break-before:auto}}
`;

export function evidenceReadingCopy(b: EvidenceBundle): string {
  const title = clean(b.conversation.title).trim() || `Conversation ${b.conversation.id}`;
  const goal = prose(b.conversation.goal);
  const answer = prose(b.conversation.result ?? "");
  const claims = b.citations.claims;
  const coverage = b.citations.total ? `${Math.round(b.citations.coverage * 100)}% (${b.citations.cited}/${b.citations.total})` : "not available";
  const taskRows = b.tasks
    .map(
      (task) =>
        `<tr><td>#${esc(task.id)}</td><td>${esc(task.role)}</td><td>${esc(task.harness ?? "none")}</td><td>${esc(task.status)}</td><td>${esc(iso(task.updatedAt))}</td></tr>`,
    )
    .join("");
  const recentRuns = b.runs.slice(-10);
  const runRows = recentRuns
    .map(
      (run) =>
        `<tr><td>#${esc(run.taskId)}</td><td>${esc(run.harness)}</td><td>${esc(run.purpose)}</td><td>${esc(run.status)}</td><td>${esc(iso(run.endedAt))}</td></tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'">
<title>${esc(title)} — evidence reading copy</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<p class="eyebrow">VicBot evidence reading copy</p>
<h1>${esc(title)}</h1>
<p class="meta">Conversation #${esc(b.conversation.id)} · ${esc(b.conversation.status)} · generated ${esc(iso(b.generatedAt))} · requested task #${esc(b.requested)}</p>
<p class="meta">Verdict: ${b.verdict ? `<strong>${esc(b.verdict.decision)}</strong>${b.verdict.purpose ? ` (${esc(b.verdict.purpose)} run)` : ""} — ${esc(b.verdict.reason)}` : "none recorded"} · Review: ${esc(b.review.note)}</p>
</header>
<p class="print-hint no-print">This is a reading copy, not a generated PDF. Use your browser's Print command and choose “Save as PDF” if you want a PDF file.</p>
<div class="disclaimer"><strong>What this is.</strong> Generated from VicBot's task record. Most URLs were observed in the record; a row marked reported was declared fetched by the harness itself. This document fetches and verifies nothing. A citation marker records that a URL appeared in the same sentence, not that the page supports the claim. A support check is model judgement, not proof. Absence of a source is weak evidence, because the stored tool log is summarized.</div>
<section>
<h2>Question</h2>
${goal.html || `<p class="muted">No question recorded.</p>`}
</section>
<section>
<h2>Answer</h2>
${answer.html || `<p class="muted">No answer recorded.</p>`}
</section>
<section>
<h2>Claim citations</h2>
<p>Coverage: <strong>${esc(coverage)}</strong>${b.citations.exempt ? ` · ${b.citations.exempt} no-change statement(s) not counted` : ""}${b.citations.unresolved ? ` · ${b.citations.unresolved} marker(s) without a matching Sources entry` : ""}</p>
<p class="muted">${esc(b.citations.note)}</p>
${b.citations.truncated ? `<p class="muted">Only the first ${claims.length} claims were checked; the JSON bundle carries the same cut.</p>` : ""}
${claims.length ? `<ol class="claims">${claims.map(claimHtml).join("")}</ol>` : `<p class="muted">No claim-like sentences were available to check.</p>`}
</section>
<section>
<h2>Sources <span class="muted">(${b.sources.length}${b.sourcesTruncated ? ", truncated" : ""})</span></h2>
${b.sourcesTruncated ? `<p class="bad">The source list was cut at the 500-source scan cap; this reading copy shows what the bundle contains.</p>` : ""}
${b.sources.length ? `<ol class="sources">${b.sources.map(sourceHtml).join("")}</ol>` : `<p class="muted">No source URLs were recorded in this conversation. This does not prove that no research happened: the stored tool log is summarized and may not contain URLs.</p>`}
</section>
<section>
<h2>Checks</h2>
${b.checks.length ? `<ol class="checks">${b.checks.map(checkHtml).join("")}</ol>` : `<p class="muted">No checks were recorded for this conversation.</p>`}
</section>
<section>
<h2>Record</h2>
${b.tasksTruncated ? `<p class="bad">The task tree was cut at the 60-task scan cap.</p>` : ""}
<div class="table-wrap"><table class="tasks"><thead><tr><th>Task</th><th>Role</th><th>Harness</th><th>Status</th><th>Updated</th></tr></thead><tbody>${taskRows}</tbody></table></div>
<p class="muted">${b.runs.length} run(s) recorded${b.runs.length > recentRuns.length ? `; the newest ${recentRuns.length} are shown` : ""}.</p>
${recentRuns.length ? `<div class="table-wrap"><table><thead><tr><th>Task</th><th>Harness</th><th>Purpose</th><th>Status</th><th>Ended</th></tr></thead><tbody>${runRows}</tbody></table></div>` : ""}
</section>
<section>
<h2>Open questions</h2>
${b.openQuestions.length ? `<ul>${b.openQuestions.map((question) => `<li>${esc(question)}</li>`).join("")}</ul>` : `<p class="muted">None recorded.</p>`}
</section>
<section>
<h2>Declared files</h2>
${b.files.declared.length ? `<ul>${b.files.declared.map((file) => `<li><code>${esc(file)}</code></li>`).join("")}</ul>` : `<p class="muted">None declared. Changed files are not recorded in this bundle.</p>`}
</section>
<footer>Evidence format ${esc(b.format)} · generated ${esc(iso(b.generatedAt))} · a reading copy of the local record, not a generated PDF and not proof that any source supports the answer.</footer>
</body>
</html>
`;
}
