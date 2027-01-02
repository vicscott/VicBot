import {expect,test} from 'bun:test';
import {join} from 'node:path';
import {mkdirSync,readFileSync,writeFileSync,symlinkSync} from 'node:fs';
import {fixture,makeRun} from './workspace-comm-support';
import {captureBrief} from '../src/engine/brief';
import {deliverText,deliveredBytes,deliveryReceipts} from '../src/engine/task-delivery';
import {fileReceipt} from '../src/engine/verify';
import {hostReaders} from '../src/harness/pi-contract';
import type {HarnessPolicy} from '../src/harness/types';
import type {Task} from '../src/types';

test('the delivery script has no shell, private reader, web or generic file tool',()=>{
  const policy={tools:'edit',trust:'workspace',sandbox:'workspace-write',network:false,web:false,maxToolCalls:2} as HarnessPolicy;
  expect(hostReaders(['deliver_file'],policy)).toEqual(['deliver_file']);
  const publicTools=['deliver_file','paper_search','fetch_content'];
  expect(hostReaders(publicTools,{...policy,web:true})).toEqual(publicTools);
  expect(hostReaders(publicTools,policy)).toEqual([]);
  for(const privateTool of ['read','memory_search','attachment_read','plugin_read','bash'])
    expect(hostReaders([...publicTools,privateTool],{...policy,web:true})).toEqual([]);
  for(const p of [{network:true},{web:true},{maxToolCalls:1},{trust:'read'},{tools:'none'}])expect(hostReaders(['deliver_file'],{...policy,...p} as HarnessPolicy)).toEqual([]);
  expect(hostReaders(['deliver_file','memory_search'],policy)).toEqual([]);
});

test('exclusive task file survives replay, cannot accept unknown writes, and download requires both matching receipts',()=>{
  const {root,store,dirs,restore}=fixture();
  try {
    const cwd=join(dirs.VICBOT_WORK_DIR!,root.id);
    mkdirSync(cwd);
    const path='mean.csv',content='a,b,mean\n3,5,4\n';
    const task:Task={...root,goal:'Use counts.txt to create mean.csv',cwd,status:'done',web:false,role:'build',trust:'workspace',shape:'single',meta:{inputDir:dirs.VICBOT_WORK_DIR!,taskWorkspace:'1',workspaceOnly:'1',fileDelivery:'1',actorScope:'full'},contract:{artifacts:[path,'exists.txt','linked.txt'],constraints:[],acceptance:[]}};
    store.putTask(task);
    const run=store.putRun(makeRun(task.id,{harness:'pi',brief:captureBrief(task),attemptId:'producer',outcome:'pass',trust:'workspace',toolCalls:3}));
    writeFileSync(join(cwd,'exists.txt'),content);
    symlinkSync(join(cwd,'exists.txt'),join(cwd,'linked.txt'));
    for(const name of ['../bad','other.txt','exists.txt','linked.txt'])expect(()=>deliverText(task,run,{path:name,content})).toThrow();
    expect(()=>deliverText({...task,web:true},run,{path,content})).toThrow();
    expect(JSON.parse(deliverText(task,run,{path,content})).result.replay).toBeFalse();
    expect(JSON.parse(deliverText(task,run,{path,content})).result.replay).toBeTrue();
    expect(store.ledgerRows(task.id).filter(r=>r.action==='delivery.created')).toHaveLength(1);
    expect(()=>deliverText(task,run,{path,content:'replacement'})).toThrow();
    expect(readFileSync(join(cwd,path),'utf8')).toBe(content);
    expect(()=>deliveredBytes(task,path)).toThrow();
    store.addCheck({taskId:task.id,runId:run.id,attempt:1,kind:'artifact',checkId:'file-0',ok:true,detail:'ok',receipt:fileReceipt(cwd,path)});
    expect(deliveryReceipts(task)).toContain('exclusively created');
    expect(deliveredBytes(task,path).toString()).toBe(content);
    for(let i=0;i<1001;i++)store.ledger({taskId:task.id,runId:null,action:'progress',initiator:'engine',device:null,detail:{i}});
    expect(deliveredBytes(task,path).toString()).toBe(content);
    expect(JSON.parse(deliverText(task,run,{path,content})).result.replay).toBeTrue();
    expect(deliveryReceipts(task)).toContain('exclusively created');
    const read={kind:'tool' as const,id:'i',parentToolCallId:'script',name:'read',input:''};
    for(const [id,name] of [['script','codemode'],['i','read'],['o','deliver_file']] as const)
      store.event(task.id,run.id,{...read,id,name,parentToolCallId:id==='script'?undefined:'script',phase:'start'});
    const matched='read-ok:'+new Bun.CryptoHasher('sha256').update('counts.txt').digest('hex');
    store.event(task.id,run.id,{...read,phase:'end',ok:true,resultState:matched,parentToolCallId:'other'});
    expect(deliveryReceipts(task)).toContain('read (unconfirmed)');
    expect(deliveryReceipts(task)).not.toContain('counts.txt');
    store.event(task.id,run.id,{...read,phase:'end',ok:true,resultState:matched});
    expect(deliveryReceipts(task)).toContain('read "counts.txt" (succeeded)');
    expect(()=>deliveredBytes({...task,resultInvalid:true},path)).toThrow();
    expect(()=>deliveredBytes({...task,goal:'modified'},path)).toThrow();
    writeFileSync(join(cwd,path),'changed');
    expect(deliveryReceipts(task)).toBe('');
    expect(()=>deliveredBytes(task,path)).toThrow();
    expect(()=>deliverText(task,run,{path,content})).toThrow();
  } finally {store.close(); restore()}
});
