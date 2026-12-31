import {createHash,randomUUID} from 'node:crypto';
import {db} from '../store';
import {stillAuthorized} from '../pending-say';
import type {Card,Run,Scope,Task} from '../types';

// The raw payload stays in this process. The shared thread, notifications and
// persistent approval history contain neither the preview nor its capability.
type Actor={device:string;scope:Scope};
type Pending={decision?:string;recipient:string;payload:string;token:string;expires:number;current:()=>boolean};
const pending=new Map<string,Pending>();
function live(id:string,actor:Actor){
  const p=pending.get(id);
  if(!p || actor.scope!=='full' || !stillAuthorized(actor) || p.expires<=Date.now() || !p.current() || db().card(id)?.status!=='open')throw Error('No current disclosure request');
  return p;
}
export function disclosurePreview(id:string,actor:Actor){
  const {recipient,payload,token,expires}=live(id,actor);
  return {recipient,payload,token,expires};
}
export function decideDisclosure(card:Card,actor:Actor,option:string|null,token:string|null){
  const p=live(card.id,actor);
  if(token!==p.token || (option!=='allow' && option!=='deny'))throw Error('Review the exact outgoing request first');
  const result=db().answerCard(card.id,{device:actor.device,option,text:null});
  if(!result)throw Error('Disclosure request expired');
  p.decision=option;
  return result;
}
// A connector supplies an already-authorized, versioned file reader. Never give it a
// reusable approval or reopen a mutable pathname after the decision.
export async function sendConfirmedFile(task:Task,run:Run,recipient:string,
  read:()=>{name:string;version:string;bytes:Uint8Array},current:()=>boolean,
  send:(target:string,name:string,data:Uint8Array)=>Promise<void>) {
  if(run.taskId!==task.id || !current() || !recipient.trim() || /[\r\n\0]/.test(recipient))return false;
  const snapshot=()=>{
    const {name,version,bytes}=read();
    if(!version || !name || /[\\/\x00-\x1f]/.test(name))throw Error('Invalid file reference');
    const data=Uint8Array.from(bytes);
    const payload=JSON.stringify({name,version,bytes:data.byteLength,sha256:createHash('sha256').update(data).digest('hex')});
    return {name,data,payload};
  };
  const before=snapshot();
  if(!await allowDisclosure(task,run,recipient,before.payload,current))return false;
  const after=snapshot();
  if(before.payload!==after.payload || !current())return false;
  await send(recipient,after.name,after.data);
  return true;
}

export async function allowDisclosure(task:Task,run:Run,recipient:string,payload:string,current:()=>boolean){
  const device=task.meta.actorDevice;
  if(!device || task.meta.actorScope!=='full' || !stillAuthorized({device,scope:'full'}) || !current())return false;
  const id='c_'+randomUUID();
  const expires=Date.now()+40_000;
  const valid=()=>Date.now()<expires && current() && stillAuthorized({device,scope:'full'});
  const request:Pending={recipient,payload,token:randomUUID(),expires,current:valid};
  pending.set(id,request);
  const store=db();
  try {
    store.putCard({id,taskId:task.id,kind:'approval',title:'确认本次外发 · Review outgoing request',body:'',data:{disclosure:run.id},options:[],allowText:false,status:'open',answer:null,createdAt:Date.now(),answeredAt:null});
    while(valid()){
      const card=store.card(id);
      if(card?.status!=='open'){
        const approved=request.decision==='allow' && card?.status==='answered' && card.answer?.option==='allow' && stillAuthorized({device:card.answer.device,scope:'full'});
        return !!approved && valid();
      }
      await Bun.sleep(150);
    }
    return false;
  } finally {
    pending.delete(id);
    const card=store.card(id);
    if(card?.status==='open')store.putCard({...card,status:'expired'});
  }
}
