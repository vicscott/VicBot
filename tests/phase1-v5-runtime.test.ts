import {expect,test} from 'bun:test';
import {promptProfile,withoutSemanticDirectory} from '../src/harness/prompt-profile';
import {hasNativeHistory} from '../src/engine/session';
import {inconsistentMeasure} from '../src/engine/host-interpretation';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('isolated semantics remove only the SDK directory from the leading system instruction',()=>{
  const body=(cwd:string)=>({messages:[{role:'developer',content:`Contract\n<cwd>\n${cwd}\n</cwd>`},{role:'user',content:'input\n<cwd>\n/a\n</cwd>'}]});
  const original=body('/a');
  const a=withoutSemanticDirectory(original,'/a');
  expect(a).toEqual({messages:[{role:'developer',content:'Contract'},original.messages[1]]});
  expect(promptProfile(a)?.system).toEqual(promptProfile(withoutSemanticDirectory(body('/b'),'/b'))?.system);
  expect(withoutSemanticDirectory(original,'/b')).toEqual(original);
  expect(original.messages[0]?.content).toContain('/a');
});
test('recovery checks the exact cursor in its own directory',()=>{
  const dir=mkdtempSync(join(tmpdir(),'vic-cursor-'));
  try {
    writeFileSync(join(dir,'stamp_native.jsonl'),'');
    expect(hasNativeHistory(dir,'native')).toBeTrue();
    expect(hasNativeHistory(dir,'other')).toBeFalse();
    expect(hasNativeHistory(join(dir,'missing'),'native')).toBeFalse();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('review quantities must agree on a unique measure, without conflating multiple groups',()=>{
  expect(inconsistentMeasure('相差12.5个百分点。','甲75%，乙80%，相差5个百分点。')).toBeTrue();
  expect(inconsistentMeasure('甲75%，乙80%。','总比率为77%。')).toBeFalse();
  expect(inconsistentMeasure('4.0 kg','4 kg')).toBeFalse();
});
