import { capabilityRequestId } from "../capabilities/registry";
import { runToolFreeModel } from "./model-call";
import { extract, extractionInstruction, paper_search, paper_metadata, paper_read, type Candidate } from "./paper-tools";
import type { Task } from "../types";
import type { LookupDeps } from "../lookup";
import { publicLookupUrl, publicQuery } from "./public-query";
import { scanUrls } from "../urls";
import { readLink } from "../link-reader";

export const paperInstructions = `For scholarly works mentioned in any message, open shared WeChat content with wechat-article.query first. For other public articles supplied by URL, use tools.extract({url}) unless already opened. For DOI, PMID, arXiv or already opened content, in Code Mode use (await tools.extract({})).result.papers on this turn and opened content. For each clue pass its query unchanged to tools.paper_search({query}). Compare result.papers with the clue using identifiers, title, year and authors. Never assume the first result matches. Use tools.paper_metadata({candidate}) on plausible results, then tools.paper_read({candidate}) on confirmed papers. All return .result. Follow next as offset to read remaining text. Separate preprints from published versions. State ambiguous matches. Use only details supported by the returned records and the actual passages read. Do not add publication venues, dates, affiliations, precise version claims, performance figures or section numbers from memory. If a field is missing mark it unknown. Cite the paper URL and mark full text vs abstract vs metadata. Give title, authors, journal, year, identifiers and affiliations when known. For a shared study summarize background and objectives, data and methods, main results with figures, and conclusions. For a specific question focus on that question. Never infer results from metadata or present secondary reporting as primary evidence.`;

// One instance per bridge. No article text, search terms or handles survive this run.
export function paperSession(request: string, connected: boolean) {
  const sources = new Set<string>();
  const queries = new Map<string, string>();
  const candidates = new Map<string, Candidate>();
  const verified = new Map<string, Awaited<ReturnType<typeof paper_metadata>>>();
  const readings = new Map<string, Awaited<ReturnType<typeof paper_read>>>();
  const handle = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
  return {
    add(text: string) {
      if (sources.size < 12) sources.add(text.slice(0, 26000));
    },
    async call(name: string, data: Record<string, unknown>, authorized: () => Task, signal: AbortSignal) {
      const check = () => {
        signal.throwIfAborted();
        if (process.env.VICBOT_PI_WEB === "0") throw Error("Research permission changed");
        return authorized();
      };
      const task = check();
      const deps: LookupDeps = {
        request: (url, init) => {
          check();
          return fetch(url, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal });
        },
      };
      if (name === "extract") {
        if (data.url !== undefined) {
          const url = publicLookupUrl(String(data.url));
          if (!scanUrls(request).some((c) => c.url === url)) throw Error("URL permission missing");
          const page = await readLink(url, {
            signal,
            active: () => {
              check();
              return true;
            },
          });
          check();
          if (!page.text || page.error || page.blocked) throw Error("No readable article");
          sources.add(`${page.title ?? ""}\n${page.text.slice(0, 26000)}`);
        }
        const papers = await extract([request, ...sources].join("\n\n"), async (prompt) => {
          const result = await runToolFreeModel({
            taskId: task.id,
            requestId: capabilityRequestId(task),
            kinds: ["paper-extraction"],
            purpose: "semantics",
            scope: task.meta.actorScope === "full" ? "full" : "standard",
            signal,
            timeoutMs: 40000,
            system: extractionInstruction,
            prompt,
          });
          if (!result.ok || !result.text) throw Error("Paper extraction unavailable");
          return result.text;
        });
        check();
        return {
          papers: papers.map(({ query, ...clue }) => {
            const id = handle("clue");
            queries.set(id, query);
            return { ...clue, query: id };
          }),
        };
      }
      if (name === "paper_search") {
        const query = String(data.query);
        const terms = queries.get(query);
        if (!terms && (connected || query.startsWith("clue_"))) throw Error("Missing extracted paper query permission");
        const result = await paper_search(terms ?? publicQuery(query), deps);
        check();
        return {
          ...result,
          papers: result.papers.map((p) => {
            const candidate = handle("paper");
            candidates.set(candidate, p);
            return { ...p, candidate };
          }),
        };
      }
      const key = String(data.candidate);
      const candidate = candidates.get(key);
      if (!candidate) throw Error("Unknown paper candidate");
      if (name === "paper_metadata") {
        const paper = verified.get(key) ?? (await paper_metadata(candidate, deps));
        check();
        verified.set(key, paper);
        const { abstract, ...fields } = paper;
        return { ...fields, candidate: key, hasAbstract: !!abstract };
      }
      const paper = verified.get(key);
      if (!paper || name !== "paper_read") throw Error("Verify candidate metadata first");
      const page = readings.get(key) ?? (await paper_read(paper, deps));
      check();
      readings.set(key, page);
      const offset = Number(data.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > page.text.length) throw Error("Invalid page offset");
      const end = offset + 12000;
      return { ...page, candidate: key, text: page.text.slice(offset, end), next: end < page.text.length ? String(end) : null };
    },
  };
}
