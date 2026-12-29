import type { PluginDefinition } from '../plugin-capabilities';
import { parsePluginResult } from '../plugin-result';
import { professionalPluginDefinitions } from './registry';
import { professionalPluginInstalled } from './install';
import { type ProfessionalPluginId } from './types';
import { scheduleConference, planText } from './conference';
import { compareDocuments } from './document-diff';
import { validateCitations, formatCitationReport } from './citations';

// In the shared catalogue, arguments are content. Only the explicit local CLI may open paths.
export function inlineDefinitions(): PluginDefinition[] {
  return professionalPluginDefinitions().map(def => {
    const [id,title,input] = def.id==='conference'
      ? ['plan','Plan attendance from inline schedule JSON','<schedule-json>'] as const
      : def.id==='latex' ? ['citations','Check citation keys against inline BibTeX','<tex> <bibtex>'] as const
      : ['diff','Compare inline document versions','<old-text> <new-text>'] as const;
    const plugin = def.id as ProfessionalPluginId;
    return {...def, inlineRead:(action:string,args:string[])=>runInline(plugin,action,args), actions:[{id,title,usage:`vic plugins run ${def.id} ${id} ${input}`,readOnly:true}]};
  });
}

export function runInline(plugin: ProfessionalPluginId, action: string, args: string[]) {
  if (!professionalPluginInstalled(plugin)) throw Error('Professional plugin disabled');
  if (args.length !== (plugin==='conference'?1:2) || args.some(arg=>!arg.trim() || arg.length>32000)) throw Error('Expected bounded inline content');
  const [first,second]=args as [string,string];
  let text:string, data:unknown, detail:string, ok=true;
  if (plugin==='conference' && action==='plan') {
    const plan=scheduleConference(JSON.parse(first));
    text=planText(plan); data=plan; ok=plan.ok;
    detail=`${plan.selected.length} selected, ${plan.conflicts.length} conflicts`;
  } else if(plugin==='latex' && action==='citations') {
    const report=validateCitations(first,second);
    text=formatCitationReport(report); data=report; ok=report.ok;
    detail=`${report.counts.errors} errors, ${report.counts.warnings} warnings`;
  } else if(plugin==='documents' && action==='diff') {
    const comparison=compareDocuments(first,second);
    detail=`${comparison.summary.added} added, ${comparison.summary.removed} removed`;
    text=comparison.unified||detail; data=comparison;
  } else throw Error('Unknown inline action');
  const receipt=parsePluginResult({status:ok?'success':'failed',checks:[{id:action,ok,detail}],artifacts:[],evidence:[detail],missingInputs:[],warnings:[]});
  if(!receipt) throw Error('Invalid inline receipt');
  return {plugin,action,text,data,receipt,sourceIds:[]};
}
