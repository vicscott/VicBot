import {test,expect} from 'bun:test';
import {mkdtempSync,writeFileSync,symlinkSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileReceipt,runDeterministic} from '../src/engine/verify';
import {validatePlan} from '../src/engine/plan';
import type {Task,PlanItem} from '../src/types';

test('only an actual in-scope file can support an artifact or table receipt',async()=>{
  const base=mkdtempSync(join(tmpdir(),'vic-delivery-'));
  try {
    const cwd=join(base,'workspace');mkdirSync(cwd);
    writeFileSync(join(base,'outside.csv'),'n\n3\n5\n');
    symlinkSync(join(base,'outside.csv'),join(cwd,'alias.csv'));
    for(const path of ['../outside.csv','alias.csv','missing.csv']) {
      expect(fileReceipt(cwd,path)).toMatchObject({exists:false,sha256:null});
      expect((await runDeterministic({cwd} as Task,{kind:'artifact',id:'delivery',path,minBytes:1}))?.ok).toBeFalse();
    }
    writeFileSync(join(cwd,'out.csv'),'n\n3\n5\n');
    expect((await runDeterministic({cwd} as Task,{kind:'table',id:'delivery',path:'out.csv',required:['n']}))?.ok).toBeTrue();
  } finally { rmSync(base,{recursive:true,force:true}); }
});

test('a chair must assign a writer for a required table and avoid two writers',()=>{
  const parent={contract:{artifacts:[],constraints:[],acceptance:[{id:'table',kind:'table' as const,path:'out.csv'}]}};
  const item:PlanItem={key:'a',goal:'prepare the requested data',route:'build',effort:'quick',dependsOn:[],artifacts:['out.csv']};
  expect(validatePlan([{...item,route:'explore'}],parent)).toContain('out.csv');
  expect(validatePlan([item,{...item,key:'b'}],parent)).toContain('multiple writers');
  expect(validatePlan([item],parent)).toBeNull();
});
