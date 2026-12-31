import { validateReader,readStatus,scriptDeadline,SCRIPT_NAME } from './pi-contract';
import {PI_EDIT_TOOL_NAMES,sameNames,PI_TOOL_RESULT_MAX_CHARS,type PiWireSpec,type PiWorkerMessage} from './pi-protocol';
import type {RunSpec} from './types';
import type {VEvent} from '../types';

type ToolEvent=Extract<VEvent,{kind:'tool'}>;
import {createHash} from 'node:crypto';
type Invocation={name:string;parent?:string;sent:boolean;ended:boolean;status?:string;pathHash?:string};
const concurrentScripts=4;
let reserved=0;

/** State belongs to one spawned worker. SDK starts (including the synthetic nested starts)
 * are counted once by execute(). IPC dispatch must consume exactly one matching live start. */
export class PiDispatch {
  private readonly calls=new Map<string,Invocation>();
  private readonly requests=new Set<string>();
  private readonly slots=new Map<string,{deadline:number;timer:ReturnType<typeof setTimeout>}>();

  private readonly readers:string[];
  private ready=false;
  constructor(private readonly wire:PiWireSpec,private readonly run:RunSpec,private readonly terminate:()=>void){

    this.readers=wire.gateway?.readers??[];
  }
  accept(msg:Extract<PiWorkerMessage,{t:'ready'}>) {
    const expected=this.readers.length ? [SCRIPT_NAME] : [];
    if(this.ready || !sameNames(msg.tools,expected) || !sameNames(msg.gateway?.callable,[]) ||
      !sameNames(msg.gateway?.readers,this.readers)) return false;
    this.run.piGateway?.accepted?.([...this.readers]);
    return this.ready=true;
  }
  private release(id:string){
    const slot=this.slots.get(id);
    if(!slot) return;
    clearTimeout(slot.timer);
    this.slots.delete(id);
    --reserved;
  }
  dispose(){for(const id of this.slots.keys()) this.release(id);}
  private liveParent(id:string) {
    const slot=this.slots.get(id);
    return !!slot && Date.now()<slot.deadline;
  }
  observe(event:ToolEvent):ToolEvent {
    const {id,name,parentToolCallId:parent,phase}=event;
    if(!this.ready || !id || typeof id!=='string' || id.length>256 || typeof event.input!=='string') throw Error('Invalid Pi tool event');
    const call=this.calls.get(id);
    if(phase==='start'){
      if(call || this.calls.size>=this.wire.policy.maxToolCalls ||
        (parent!==undefined ? !this.readers.includes(name)||!this.liveParent(parent)
          : name!==SCRIPT_NAME || !this.readers.length)) throw Error('Invalid Pi tool start or budget');
      this.calls.set(id,{name,parent,sent:false,ended:false});
      return event;
    }
    if(phase!=='end' || !call || call.name!==name || call.parent!==parent || call.ended) throw Error('Unmatched Pi tool end');
    if(event.ok && (name===SCRIPT_NAME || parent!==undefined) &&
        (!this.liveParent(parent??id) || !this.run.piGateway?.current())) throw Error('Expired Pi script or authorization changed');
    call.ended=true;
    this.release(id);
    const status=call.status;
    if(event.ok && (!call.sent || !status || status==='failed')) throw Error('Missing Pi host receipt');
    const resultState = !event.ok ? 'failed' : call.pathHash ? 'read-ok:'+call.pathHash : name===SCRIPT_NAME ? 'ok' : status??'ok';
    return {...event,resultState};
  }
  async dispatch(msg:Extract<PiWorkerMessage,{t:'tool_request'}>,stopped:()=>boolean){
    const {callId,parent,name,input}=msg;
    const call=callId && this.calls.get(callId);
    if(!callId || !call || call.ended || call.sent || call.name!==name || call.parent!==parent || this.requests.has(msg.id)) throw Error('Unmatched Pi host request');
    call.sent=true;
    this.requests.add(msg.id);
    call.status='failed';
    const check=()=>{
      if(stopped() || !this.run.piGateway?.current() || (parent && !this.liveParent(parent))) throw Error('Run ended or authorization changed');
    };
    check();
    if(name===SCRIPT_NAME){
      if(this.slots.size || reserved>=concurrentScripts) throw Error('Local calculation capacity exhausted');
      ++reserved;
      const duration=scriptDeadline(this.readers);
      this.slots.set(callId,{deadline:Date.now()+duration,timer:setTimeout(this.terminate,duration+2000)});
      call.status='admitted';
      return {result:'{}',state:'admitted'};
    }
    if (parent && (PI_EDIT_TOOL_NAMES as readonly string[]).includes(name) && this.readers.includes(name)) {
      if(this.wire.gateway?.host)validateReader(name,input,true);
      call.pathHash=createHash('sha256').update((input as {path:string}).path.replace(/^\.\//,'')).digest('hex');
      this.run.piGateway?.privateRead?.();
      // The isolated SDK worker performs the read under its existing filesystem sandbox.
      call.status='admitted';
      return {result:'{}',state:'admitted'};
    }
    const bridge=this.run.hostTools;
    if(!bridge || !this.wire.tools?.includes(name) || !bridge.names.includes(name)) throw Error('Unavailable host tool');
    validateReader(name,input,parent !== undefined);
    const capture=this.run.piGateway?.capture;
    const invoke = () => bridge.call(name, input, {script: !!parent, current: () =>
      !stopped() && !!this.run.piGateway?.current() && (!parent || this.liveParent(parent))});
    const result=await (capture ? capture(callId,invoke) : invoke());
    check();
    if(typeof result!=='string'||result.length>PI_TOOL_RESULT_MAX_CHARS) throw Error('Result too large or invalid. Request a smaller range.');
    const state=readStatus(name,result);
    // Research tools return an untrusted text envelope. The sandbox IPC accepts
    // JSON only. Preserve that envelope verbatim and leave direct responses alone.
    if (parent && state === 'text') {
      const wrapped = JSON.stringify({ok:true,tool:name,result:{text:result}});
      if (wrapped.length > PI_TOOL_RESULT_MAX_CHARS) throw Error('Result too large for script');
      call.status = state;
      return {result:wrapped,state};
    }
    call.status=state;
    return {result,state};
  }
}
