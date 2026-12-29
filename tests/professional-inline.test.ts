import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,useStore} from '../src/store';
import {createTask} from '../src/engine/create';
import {workReportFor} from '../src/engine/work-summary';
import {attachmentAdvice} from '../src/professional/attachment-advice';
import {setProfessionalPluginInstalled} from '../src/professional/install';
import {pluginCapability,runPluginAction} from '../src/plugin-capabilities';

test('the opt-in worker catalogue plans an early departure and records a bounded receipt', async()=>{
  const prev=process.env.VICBOT_PRO_DIR;
  const dir=mkdtempSync(join(tmpdir(),'vic-pro-'));
  process.env.VICBOT_PRO_DIR=dir;
  try {
    useStore(new Store(':memory:'));
    const task=createTask({goal:'会议安排',route:'explore',role:'chat',effort:'quick',cwd:dir});
    const ctx={taskId:task.id,runId:null,scope:'standard',initiator:'model',taskRole:'chat',runRole:'worker',includePersonal:false,device:'local'} as const;
    expect(pluginCapability('conference')).toBeNull();
    const image={mime:'image/png',excerpt:'09:00-10:00 A Open Science\n09:20-10:10 B Writing\nWalk time A to B: 10 minutes'};
    expect(attachmentAdvice([image],false)).toBe('');
    setProfessionalPluginInstalled('conference',true);
    expect(attachmentAdvice([image],true)).toContain('09:10');
    expect(attachmentAdvice([image,image],true)).toBe('');
    expect(attachmentAdvice([{...image,excerpt:image.excerpt.split('Walk')[0]!}],true)).toBe('');
    const day='2026-05-01';
    const agenda={talks:[
      {id:'open',title:'Open Science',room:'A',start:'09:00',end:'10:00',day},
      {id:'write',title:'Academic Writing',room:'B',start:'09:20',end:'10:10',day},
      {id:'review',title:'Peer Review',room:'A',start:'10:25',end:'11:00',day},
    ],preferences:{mustSee:['write','review'],allowPartial:true,walking:{defaultMinutes:10}}};
    const result=await runPluginAction('conference','plan',[JSON.stringify(agenda)],ctx);
    expect(result.receipt?.status).toBe('success');
    expect(result.data).toMatchObject({selected:[{id:'open',attendedTo:'09:10'},{id:'write',leaveAt:'09:10'},{id:'review',attendedFrom:'10:25'}]});
    expect(workReportFor(task).pluginResults).toEqual([result.receipt!]);
    await expect(runPluginAction('conference','export',['file'],ctx)).rejects.toThrow();
    await expect(runPluginAction('conference','plan',['file'],ctx)).rejects.toThrow();
    await expect(runPluginAction('conference','plan',[JSON.stringify(agenda)],{...ctx,scope:'notify'})).rejects.toThrow();
    setProfessionalPluginInstalled('latex',true);
    expect((await runPluginAction('latex','citations',['\\cite{x}','@article{y,title={Title}}'],ctx)).receipt?.status).toBe('failed');
    await expect(runPluginAction('latex','compile',['.'],ctx)).rejects.toThrow();
    setProfessionalPluginInstalled('documents',true);
    expect((await runPluginAction('documents','diff',['before','after'],ctx)).receipt?.status).toBe('success');
  } finally {
    if(prev===undefined) delete process.env.VICBOT_PRO_DIR; else process.env.VICBOT_PRO_DIR=prev;
    rmSync(dir,{recursive:true,force:true});
  }
});
