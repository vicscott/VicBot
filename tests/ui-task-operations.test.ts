import { expect, test } from "bun:test";
import { moveDirections } from "../ui/features/inbox/order";
import { canWrite, contractInput, editable, evidenceFile, formats, updateCriteria } from "../ui/features/task/operations";
import { validateContract } from "../src/engine/contract";

test('editing criteria preserves file checks and blocked tasks cannot be edited',()=>{
  const contract=validateContract({constraints:['old'],artifacts:['paper.txt'],acceptance:[{kind:'artifact',id:'draft',path:'paper.txt',minBytes:1}]});
  expect(editable({status:'blocked',contract},'full')).toBe(false);
  expect(updateCriteria(contract,'  Cite sources\n\nFlag gaps ')).toEqual({...contract,constraints:['Cite sources','Flag gaps']});
});

test("the queue never offers a move across the star boundary", () => {
  const items = [true, true, false, false, false].map((important) => ({ important }));
  expect(items.map((_, i) => moveDirections(items, i))).toEqual([["down"], ["up"], ["down"], ["up", "down"], ["up"]]);
  expect(moveDirections([{ important: false }], 0)).toEqual([]);
});

test("download paths use one encoded task component and the correct bibliography extension", () => {
  expect(Object.keys(formats)).toEqual(["md", "json", "html", "bibtex", "ris"]);
  expect(evidenceFile("task/a", "html").path).toBe("/v1/tasks/task%2Fa/evidence?format=html");
  expect(evidenceFile("t123", "bibtex").name).toBe("vicbot-evidence-t123.bib");
});

test("editing deliverables preserves the acceptance checks and splits paths without splitting spaces", () => {
  const acceptance = [{ kind: "file" as const, id: "report", path: "my report.md" }];
  const draft = contractInput({ acceptance: JSON.stringify(acceptance), artifacts: " my report.md\r\n\nfigure.png ", constraints: "offline" });
  expect(draft).toEqual({ acceptance, artifacts: ["my report.md", "figure.png"], constraints: ["offline"] });
  expect(validateContract(draft)).toMatchObject(draft!);
  for (const invalid of ["", "null", "{}", "[{}]", "[null]", "["]) expect(contractInput({ acceptance: invalid })).toBeNull();
});

test("read-only devices and in-flight checks are protected, command rules require full scope", () => {
  const task = { status: "done" as const, contract: validateContract({ acceptance: [] }) };
  expect(canWrite(undefined)).toBe(false);
  expect(canWrite("notify")).toBe(false);
  expect(editable(task, "notify")).toBe(false);
  expect(editable(task, "standard")).toBe(true);
  for (const status of ["working", "verifying", "failed", "cancelled"] as const) expect(editable({ ...task, status }, "full")).toBe(false);
  task.contract.acceptance.push({ kind: "cmd", id: "check", cmd: "true" });
  expect(editable(task, "standard")).toBe(false);
  expect(editable(task, "full")).toBe(true);
});
