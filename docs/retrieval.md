# Cited-page retrieval check

The `retrieval` check fetches the public URLs cited in a task's final answer and reports whether they
were reached. It is **reachability evidence, not entailment**: a page that loads does not prove it
supports the sentence. It is opt-in, needs a full-scope device to set, and never changes the citation
view or the source ledger. For a separate, stronger read of bounded page excerpts, see the opt-in
[support check](support.md); it is model judgement, not proof, and does not change the retrieval
verdict.

```json
{
  "id": "fetch",
  "kind": "retrieval",
  "minCoverage": 0.8,
  "maxPages": 8
}
```

`minCoverage` is the share of checked cited URLs that must return a 2xx response; it defaults to
`0.8`. `maxPages` defaults to `8` and is capped at `12`.

## What it does

1. Reads the task's own final answer and uses the same claim splitter as [citations.md](citations.md).
   Only URLs attached to a claim — inline links, bare URLs, or resolved `[n]`/`[^n]` markers — are
   considered. URLs found elsewhere in the corpus are not fetched.
2. Deduplicates URLs, checks at most `maxPages`, and fetches them concurrently.
3. A page **passes** when it returns a 2xx response. A PDF or other unreadable content type still
   counts as reached; it just contributes no text.
4. The check passes when `reached / checked >= minCoverage`. Failures list the first three with their
   status or guard reason.
5. For text pages, it also reports **lexical overlap**: the share of the claim's distinctive terms
   that appear in the visible page text. This is advisory and never changes pass/fail. A low overlap
   is a review signal, not proof that the page is unrelated; a high overlap is not proof of support.

The detail line and the Board/evidence check record say `retrieval only, not entailment` and the
advisory overlap result. Response bodies are never stored, logged or exported.

## What it refuses

The daemon is fetching URLs chosen by an answer, so the fetch layer is deliberately narrow:

- only normalized `http`/`https` URLs;
- only ports 80 and 443;
- a URL carrying credentials (`user:pass@`) is refused, not silently stripped;
- no cookies, no auth headers, no custom headers; a generic `VicBot/1.0 (local research check)`
  User-Agent identifies the client;
- the host is resolved before the request; loopback, private, link-local, CGNAT, multicast,
  documentation and metadata ranges are rejected, including IPv4-mapped, IPv4-translated and NAT64
  forms that embed one of those addresses, plus common local hostname suffixes;
- every redirect target is normalized and revalidated; at most four redirects;
- a 10-second overall timeout and a 1 MB response cap;
- only `text/html`, `application/xhtml+xml`, `text/plain`, `text/markdown` and other `text/*`
  responses are read; scripts and styles are stripped, and no JavaScript runs;
- response bodies are not written to disk or the database.

A DNS answer can change between the pre-check and the connection (rebinding); the runtime fetch does
not pin the validated address. This is a local personal tool, not a hardened multi-tenant fetcher, and
the check is restricted to full-scope devices.

## Why it is opt-in

- Fetching is network egress and can be slow; ordinary citation checks stay offline and deterministic.
- A dead or blocked source is a reason to look, not automatically a reason to fail the research. Adding
  the check is a deliberate contract edit, recorded in the ledger.
- The check cannot read a PDF, a paywall, a JavaScript-only page or a page that blocks bots. Missing
  text is not evidence that the source is bad.
- It proves neither that the page was read when the answer was written nor that the page supports the
  claim. The separate [support check](support.md) asks a reviewer to read bounded excerpts, but that is
  model judgement, not proof.

## Where it appears

- Contract editor (full-scope devices): add a check with `kind: "retrieval"`.
- Checks tab and Board: pass/fail plus the detail line and advisory overlap.
- `vic show <id>` prints the check detail.
- Evidence bundle and Markdown export: the check appears under **Checks**; the citation view is
  unchanged (it still reports markers, not fetches).
- No new route or CLI command. There is no background fetching and no page cache.

## Tests

`tests/retrieval.test.ts` covers reachability pass/fail, mixed good and 404 pages, marker-resolved
URLs, no-URL failure, private/loopback/link-local/CGNAT/metadata/documentation and port refusals,
redirect revalidation, timeout, size cap, non-text responses, HTML extraction, advisory term overlap,
contract
bounds and the full-scope rule. Production fetches are not exercised against the public web in the
test suite.
