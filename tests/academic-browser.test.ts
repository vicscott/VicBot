import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { HOME as home } from "../src/config";
import { join } from "node:path";

/**
 * Synthetic service tests: no live site, no account, no real browser. The engine seam returns a
 * fake page and the publisher host is a public IP literal, so no DNS lookup happens either.
 */

if (!home.includes("vicbot-test-")) throw Error("Requires tests/setup.ts temporary home");

const academic = await import("../src/academic-browser");
const { AcademicError, academicStatus, beginAcademic, cancelAcademic, clearAcademic, closeAcademic, markAcademicVerified, readAcademic, setAcademicEngine, setAcademicTargets } =
  academic;

const DOI = "10.1000/xyz123";
const HOST = "1.1.1.1";
const TARGET = `https://${HOST}/doi/${DOI}`;
const APPROVALS = join(home, "academic", "ego-sessions.json");
const PROFILE = join(home, "academic", "profile");

interface FakePage {
  url: string;
  landedUrl: string | null;
  html: string;
  loginWall: boolean;
  pdfUrl: string | null;
  pdf: { contentType: string | null; bytes: Uint8Array; status: number | null } | null;
  gotos: string[];
  inspectCalls: number;
  fetchCalls: string[];
  gate: Promise<void> | null;
  goto(url: string): Promise<{ status: number | null; url: string }>;
  inspect(): Promise<{ html: string; title: string; loginWall: boolean; pdfUrl: string | null }>;
  fetchPdf(url: string): Promise<{ status: number | null; contentType: string | null; bytes: Uint8Array }>;
}

let page: FakePage;
let opens: string[] = [];
let closes = 0;

function install(): void {
  page = {
    url: TARGET,
    landedUrl: null,
    html: '<!doctype html><html><head><meta name="citation_title" content="Synthetic"></head><body><article><h2>Results</h2><p>Body text.</p></article></body></html>',
    loginWall: false,
    pdfUrl: null,
    pdf: null,
    gotos: [],
    inspectCalls: 0,
    fetchCalls: [],
    gate: null,
    async goto(url) {
      if (this.gate) await this.gate;
      this.gotos.push(url);
      this.url = this.landedUrl ?? url;
      return { status: 200, url: this.url };
    },
    async inspect() {
      this.inspectCalls += 1;
      return { html: this.html, title: "Synthetic", loginWall: this.loginWall, pdfUrl: this.pdfUrl };
    },
    async fetchPdf(url) {
      this.fetchCalls.push(url);
      return this.pdf ?? { status: 404, contentType: null, bytes: new Uint8Array() };
    },
  };
  opens = [];
  closes = 0;
  setAcademicEngine({
    async open(doi) {
      opens.push(doi);
      return {
        page,
        close: async () => {
          closes += 1;
        },
      };
    },
  });
  setAcademicTargets({
    target: (doi) => (doi === DOI ? TARGET : null),
    allowed: (doi, url) => doi === DOI && (url.startsWith(`https://${HOST}/doi/${DOI}`) || url === `https://${HOST}/pdf/${DOI}.pdf`),
  });
}

beforeEach(async () => {
  await closeAcademic();
  rmSync(join(home, "academic"), { recursive: true, force: true });
  install();
});

afterEach(async () => {
  await closeAcademic();
  setAcademicEngine(null);
  setAcademicTargets(null);
});



test("begin opens the publisher in a managed space and does not observe the page", async () => {
  await beginAcademic("t1", "r1", DOI);
  expect(opens).toEqual([DOI]);
  expect(existsSync(PROFILE)).toBe(false);
  expect(page.gotos).toEqual([TARGET]);
  expect(page.inspectCalls).toBe(0);
  expect(academicStatus().busy).toBe(true);
});

test("one handoff at a time, idempotent for the same request", async () => {
  await beginAcademic("t1", "r1", DOI);
  await beginAcademic("t1", "r1", DOI);
  expect(page.gotos.length).toBe(1);
  await expect(beginAcademic("t2", "r2", DOI)).rejects.toBeInstanceOf(AcademicError);
  await expect(beginAcademic("t1", "other", DOI)).rejects.toBeInstanceOf(AcademicError);
});

test("concurrent begins serialise and only one owns the profile", async () => {
  const results = await Promise.allSettled([beginAcademic("t1", "r1", DOI), beginAcademic("t2", "r2", DOI)]);
  expect(results.filter((row) => row.status === "fulfilled").length).toBe(1);
  expect(results.filter((row) => row.status === "rejected").length).toBe(1);
});

test("read confirm needs the matching handoff and reports busy while navigating", async () => {
  expect(await readAcademic("t1", "r1", DOI, "confirm", () => true)).toBeNull();
  await beginAcademic("t1", "r1", DOI);
  let release = () => {};
  page.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice");
  await Bun.sleep(10);
  expect(academicStatus().busy).toBe(true);
  release();
  const result = await reading;
  expect(result?.html).toContain("Body text.");
  expect(page.gotos.length).toBe(2);
  expect(academicStatus().busy).toBe(true);
});

test("a login wall or a non-publisher landing reads as null", async () => {
  await beginAcademic("t1", "r1", DOI);
  page.loginWall = true;
  expect(await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice")).toBeNull();
  page.loginWall = false;
  page.landedUrl = "https://8.8.8.8/login";
  expect(await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice")).toBeNull();
});

test("the optional publisher PDF is bounded to an approved URL", async () => {
  await beginAcademic("t1", "r1", DOI);
  page.pdfUrl = `https://${HOST}/pdf/${DOI}.pdf`;
  page.pdf = { status: 200, contentType: "application/pdf", bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 1]) };
  const result = await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice");
  expect(result?.pdf).toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46, 1]));
  page.pdfUrl = "https://8.8.8.8/not-approved.pdf";
  const second = await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice");
  expect(second?.pdf).toBeUndefined();
  expect(page.fetchCalls).toEqual([`https://${HOST}/pdf/${DOI}.pdf`]);
});

test("verified reuse is scoped to the initiating owner hash", async () => {
  await beginAcademic("t1", "r1", DOI);
  expect(await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice")).not.toBeNull();
  markAcademicVerified(DOI, "wechat:alice");
  const publishers = academicStatus().publishers;
  expect(publishers.map((row) => row.host)).toEqual([HOST]);
  const status = JSON.stringify(academicStatus());
  expect(status).not.toContain("alice");
  expect(status).not.toContain(DOI);
  await cancelAcademic("t1", "r1");
  expect(await readAcademic("t9", "r9", DOI, "reuse", () => true, "wechat:bob")).toBeNull();
  expect(opens.length).toBe(1);
  expect(await readAcademic("t9", "r9", DOI, "reuse", () => true, "wechat:alice")).not.toBeNull();
  expect(opens.length).toBe(2);
  await clearAcademic();
  expect(existsSync(APPROVALS)).toBe(false);
  expect(academicStatus().publishers).toEqual([]);
  expect(await readAcademic("t9", "r9", DOI, "reuse", () => true, "wechat:alice")).toBeNull();
});

test("mark after cancel, clear or expiry is refused", async () => {
  await beginAcademic("t1", "r1", DOI);
  await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice");
  await cancelAcademic("t1", "r1");
  markAcademicVerified(DOI, "wechat:alice");
  expect(academicStatus().publishers).toEqual([]);

  install();
  await beginAcademic("t1", "r1", DOI);
  await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice");
  await clearAcademic();
  markAcademicVerified(DOI, "wechat:alice");
  expect(academicStatus().publishers).toEqual([]);
});

test("inactive runs do not navigate or inspect", async () => {
  await beginAcademic("t1", "r1", DOI);
  const before = page.gotos.length;
  expect(await readAcademic("t1", "r1", DOI, "confirm", () => false, "wechat:alice")).toBeNull();
  expect(page.gotos.length).toBe(before);
  expect(page.inspectCalls).toBe(0);
});

test("cancel is scoped to the task and request", async () => {
  await beginAcademic("t1", "r1", DOI);
  await cancelAcademic("other");
  expect(closes).toBe(0);
  await cancelAcademic("t1", "other");
  expect(closes).toBe(0);
  expect(await readAcademic("t1", "r1", DOI, "confirm", () => true, "wechat:alice")).not.toBeNull();
  await cancelAcademic("t1", "r1");
  expect(closes).toBe(1);
});

test("clear leaves browser data alone and closes the managed session", async () => {
  mkdirSync(join(home, "academic"), { recursive: true });
  writeFileSync(join(home, "academic", "keep.txt"), "keep");
  await beginAcademic("t1", "r1", DOI);
  await clearAcademic();
  expect(existsSync(PROFILE)).toBe(false);
  expect(existsSync(join(home, "academic", "keep.txt"))).toBe(true);
  expect(closes).toBe(1);
});

test("shutdown is idempotent and a later handoff starts fresh", async () => {
  await beginAcademic("t1", "r1", DOI);
  await closeAcademic();
  await closeAcademic();
  expect(closes).toBe(1);
  await beginAcademic("t2", "r2", DOI);
  expect(opens.length).toBe(2);
  expect(academicStatus().available).toBe(true);
});
