import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { egoAcademic } from "../src/academic-ego";
import { academicStatus } from "../src/academic-browser";
import { browserAvailable, browserEngine } from "../src/browser";

// Execute the exact generated programs against a synthetic Ego-Lite API.
test("the only browser is Ego-Lite, with explicit handoff and a fresh page on approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vic-ego-"));
  const log = join(dir, "actions");
  const cli = join(dir, "ego-browser");
  const old = process.env.VICBOT_EGO_BROWSER;
  const profile = process.env.VICBOT_EGO_ACADEMIC_PROFILE;
  try {
    process.env.VICBOT_EGO_BROWSER = cli;
    process.env.VICBOT_EGO_ACADEMIC_PROFILE = "fixture-profile";
    expect(browserEngine()).toBe("ego");
    expect(browserAvailable()).toBe(false);
    expect(academicStatus().available).toBe(false);
    writeFileSync(cli, `#!/usr/bin/env bun
import {appendFileSync} from 'node:fs';
const record = op => appendFileSync(${JSON.stringify(log)}, op + '\\n');
const space = {
  handOff: () => record('handOff'),
  finish: ({keep}) => record('finish:' + keep.length),
  newPage: () => ({ label: 'p2' }),
  page: label => ({
    goto: url => record('goto:' + label),
    url: () => 'https://www.science.org/doi/10.1126/test',
    evaluate: () => {record('inspect:' + label);return {html:'fixture'};}
  })
};
const createTaskSpace = (_, opts) => record('create:' + opts.profileId);
const useTaskSpace = () => space;
const takeOverTaskSpace = () => {record('resume');return space;};
const script = await Bun.stdin.text();
await Function('createTaskSpace','useTaskSpace','takeOverTaskSpace','return (async()=>{' + script + '})()')(createTaskSpace,useTaskSpace,takeOverTaskSpace);
`);
    chmodSync(cli, 0o700);
    const article = 'https://www.science.org/doi/10.1126/test';
    const first = await egoAcademic.open('10.1126/test');
    await first.page.goto(article);
    await first.page.handOff!();
    const events = () => readFileSync(log, 'utf8').trim().split('\n');
    expect(events()).toEqual(['create:fixture-profile', 'goto:p1', 'handOff']);
    await first.page.resume!();
    await first.page.goto(article);
    expect((await first.page.inspect()).html).toBe('fixture');
    await first.close();
    expect(events().slice(3)).toEqual(['resume', 'goto:p2', 'inspect:p2', 'finish:0']);
    const cancelled = await egoAcademic.open('10.1126/test');
    await cancelled.page.handOff!();
    await cancelled.close();
    expect(events().slice(7)).toEqual(['create:fixture-profile', 'handOff']);
  } finally {
    if (old === undefined) delete process.env.VICBOT_EGO_BROWSER;
    else process.env.VICBOT_EGO_BROWSER = old;
    if (profile === undefined) delete process.env.VICBOT_EGO_ACADEMIC_PROFILE;
    else process.env.VICBOT_EGO_ACADEMIC_PROFILE = profile;
    rmSync(dir, { recursive: true, force: true });
  }
});
