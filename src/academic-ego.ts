import { randomUUID } from "node:crypto";
import type { AcademicEngine, AcademicPage } from "./academic-browser";
import { egoBinary, runEgo } from "./browser-ego";
import { BROWSER } from "./config";

// This function is serialized into Ego-Lite. It cannot close over host values.
function articleDom(expected: string) {
  if (location.href !== expected) throw new Error("navigation changed");
  const status = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.responseStatus;
  if (status !== 200) throw new Error("article unavailable");
  const title = document.title ?? "";
  const text = (document.body?.innerText ?? "").slice(0, 4000);
  const loginWall =
    !!document.querySelector('input[type="password"]:not([hidden])')?.getClientRects().length ||
    /(sign in|sign-in|log in|login|access denied|purchase (this )?article|subscribe to (read|continue))/i.test(title) ||
    (text.length < 800 && /(sign in|log in|access through your institution|purchase (this )?article)/i.test(text));
  let pdfUrl: string | null = null;
  const meta = document.querySelector('meta[name="citation_pdf_url"], meta[property="citation_pdf_url"]');
  const link = document.querySelector('link[type="application/pdf"], a[type="application/pdf"]');
  const raw = meta?.getAttribute("content") ?? link?.getAttribute("href") ?? null;
  if (raw) {
    try {
      const resolved = new URL(raw, document.baseURI);
      if (resolved.protocol === "https:" || resolved.protocol === "http:") pdfUrl = resolved.toString();
    } catch {}
  }
  // Return a clean, bounded document: citation metadata plus article headings and paragraphs.
  // No element attributes survive, so signed asset or download URLs are never exposed.
  const escape = (value: string): string =>
    value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
  const metaContent = (name: string): string | null =>
    document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute("content")?.trim() || null;
  const citationTitle = metaContent("citation_title") ?? metaContent("dc.title") ?? metaContent("dcterms.title") ?? title;
  const citationDoi = metaContent("citation_doi") ?? metaContent("prism.doi") ?? metaContent("dc.identifier.doi");
  const root = document.querySelector(".article__body, .article-body, .c-article-body, #article-body") ?? document.querySelector("article, #article") ?? document.querySelector('main, [role="main"], .article');
  const parts: string[] = [];
  let chars = 0;
  for (const node of Array.from(root?.querySelectorAll("h2, h3, h4, p") ?? [])) {
    if (node.closest("header, nav, aside, footer, form, [hidden], [aria-hidden=true], [role=dialog], .abstract, .abstractSection, #abstract, [role=doc-abstract]") || !node.getClientRects().length) continue;
    const body = ((node as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
    if (!body) continue;
    const piece = body;
    chars += piece.length;
    if (chars > 400_000) { parts.length = 0; break; }
    parts.push(`<${node.tagName.toLowerCase()}>${escape(piece)}</${node.tagName.toLowerCase()}>`);
  }
  const head = [`<meta name="citation_title" content="${escape(citationTitle)}">`, citationDoi ? `<meta name="citation_doi" content="${escape(citationDoi)}">` : ""].filter(Boolean).join("");
  const html = `<!doctype html><html><head>${head}</head><body><article>${parts.join("")}</article></body></html>`;
  return { html, title, loginWall, pdfUrl };

}

// Keep the response in the publisher page. Never forward cookies or follow a redirect.
async function articlePdf({ expected, url, limit }: { expected: string; url: string; limit: number }) {
  if (location.href !== expected || new URL(url).origin !== location.origin) throw new Error("navigation changed");
  const response = await fetch(url, { mode: "same-origin", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(30000) });
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > limit) throw new Error("no PDF");
  const reader = response.body.getReader();
  const chunks: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((total += value.length) > limit) { await reader.cancel(); throw new Error("PDF too large"); }
    for (let i = 0; i < value.length; i += 16384) chunks.push(String.fromCharCode(...value.subarray(i, i + 16384)));
  }
  return { data: btoa(chunks.join("")), contentType: response.headers.get("content-type") };
}

export const academicProfile = () => process.env.VICBOT_EGO_ACADEMIC_PROFILE?.trim() || undefined;

/** Only the host can select a profile. A missing configured profile must never fall back. */
export const egoAcademic: AcademicEngine = {
  async open(doi) {
    const bin = egoBinary();
    if (!bin) throw new Error("Ego-Lite unavailable");
    const name = JSON.stringify("vicbot-paper-" + randomUUID());
    const timeout = Math.min(BROWSER.actionMs, 45000);
    const call = async (body: string) => (await runEgo(bin, [
      'const send = value => console.log("VICRESULT " + JSON.stringify(value));',
      'const name = ' + name + ';', body,
    ].join("\n"), timeout + 15000, true)).result;
    const use = 'const space = await useTaskSpace(name);';
    const options = JSON.stringify({ profileId: academicProfile() });
    await call('await createTaskSpace(name, ' + options + '); send({});');
    let handedOff = false;
    let label = "p1";
    let expected = "";
    const current = () => use + 'const page = space.page(' + JSON.stringify(label) + ');';
    const page: AcademicPage = {
      async goto(url) {
        const result = await call(current() + 'await page.goto(' + JSON.stringify(url) + ', {waitUntil:"domcontentloaded",timeout:' + timeout + '}); send({url:await page.url()});');
        expected = String(result.url);
        // Ego-Lite goto has no HTTP response. Check navigation status only after
        // the host validates the final DOI and the user has confirmed access.
        return { url: expected, status: null };
      },
      async handOff() {
        await call(use + 'await space.handOff(); send({});');
        handedOff = true;
      },
      async resume() {
        if (!handedOff) throw new Error("no handoff");
        // Never inspect a sign-in tab, even after confirmation.
        const result = await call('const space = await takeOverTaskSpace(name); const fresh = await space.newPage(); send({label:fresh.label});');
        handedOff = false;
        label = String(result.label);
      },
      async inspect() {
        const result = await call(current() + 'send(await page.evaluate((' + articleDom.toString() + '), ' + JSON.stringify(expected) + '));');
        const host = new URL(expected).hostname;
        if (!result.pdfUrl && host === "www.science.org") result.pdfUrl = "https://www.science.org/doi/pdf/" + doi;
        return result as Awaited<ReturnType<AcademicPage["inspect"]>>;
      },
      async fetchPdf(url) {
        const args = JSON.stringify({ url, expected, limit: 20 * 1024 * 1024 });
        const result = await call(current() + 'send(await page.evaluate((' + articlePdf.toString() + '), ' + args + '));');
        return { status: 200, contentType: String(result.contentType ?? ""), bytes: Buffer.from(String(result.data), "base64") };
      },
    };
    return {
      page,
      async close() {
        // Cancellation or expiry cannot take control back from the person.
        if (!handedOff) await call(use + 'await space.finish({keep:[]}); send({});');
      },
    };
  },
};
