import type { Effort, Route } from '../../../src/types';
import type { modelPolicyView } from '../../../src/bots/model-manager';
import type { PiConfiguredProviderView, PiProvidersView } from '../../../src/bots/pi-providers';
import { api } from '../../core/connection';
import { button, clock, h, toast, tr } from '../../core/dom';
import type { Section } from '../../core/feature';
import { action, confirmed, group, line, lines, loaded, select } from '../../core/kit';
import { data, type Engine } from '../../core/store';
import './policy.css';

export const ROUTE: Record<Route, () => string> = { explore: () => tr('研究','Research'), build: () => tr('编程','Build'), operate: () => tr('执行','Operate') };
export const EFFORT: Record<Effort, () => string> = { quick: () => tr('快速','Quick'), standard: () => tr('标准','Standard'), deep: () => tr('深度','Deep') };
type State = 'ready'|'paused'|'gone'|'off';
export const stateOf = (available:boolean,health:string|undefined,off=false):State => off?'off':health==='blocked'?'paused':available?'ready':'gone';
export const stateMark = (state:State) => h('span',`status ${{ready:'ok',paused:'warn',gone:'bad',off:''}[state]}`,
  {ready:tr('可用','Available'),paused:tr('暂时停止','Paused for now'),gone:tr('不可用','Unavailable'),off:tr('已停用','Turned off')}[state]);
export const retryText = (at:number|null|undefined) => at?tr(`${clock(at)} 后再试`,`Tries again after ${clock(at)}`):'';
export function picks(all:Engine[],off:string[],saved:string,fits:(engine:Engine)=>boolean):[string,string][] {
  const gone=(name:string)=>tr(`${name}（暂不可用）`,`${name} (unavailable)`);
  const able=all.filter(engine=>!off.includes(engine.id)&&fits(engine));
  const list:[string,string][]=[['',tr('自动','Automatic')],...able.map((e):[string,string]=>[e.id,e.available?e.name:gone(e.name)])];
  if(saved&&!able.some(e=>e.id===saved)) list.push([saved,gone(all.find(e=>e.id===saved)?.name??saved)]);
  return list;
}

type View=ReturnType<typeof modelPolicyView>;
const endpoint='/v1/models/policy';
const providersEndpoint='/v1/models/providers';
const labels:Record<string,[string,string]>={
  global:['默认模型','Default model'],default:['模型默认','Model default'],bot:['原有专项设置','Existing bot setting'],profile:['原有用途设置','Existing profile'],
  talk:['日常对话','Conversation'],context:['上下文管理','Context'],memory:['记忆管理','Memory'],knowledge:['个人知识与文献','Knowledge and papers'],
  research:['研究分析','Research'],task:['任务执行','Tasks'],review:['结果核验','Verification'],background:['后台整理','Background work'],
  answer:['回答','Answer'],understand:['理解问题','Understand'],resolve:['理解指代','Resolve references'],rebuild:['重建上下文','Rebuild context'],
  extract:['提取事实','Extract facts'],correct:['更正记忆','Correct memory'],classify:['文献分类','Classify'],vision:['读图','Read images'],
  analyse:['研究设计与分析','Analyse'],execute:['执行','Execute'],plan:['规划','Plan'],verify:['独立复核','Verify'],organize:['整理资料','Organize'],
};
function label(id:string){const pair=labels[id.split('.').at(-1)!];return pair?tr(...pair):id;}

function providersPanel(initial: PiProvidersView, writable: boolean, onChanged: () => Promise<void>) {
  const root = h('div', 'provider-setup');
  let editing: PiConfiguredProviderView | null = null;
  let state = initial;

  const draw = (view: PiProvidersView) => {
    state = view;
    const defaultRef = view.defaultProvider && view.defaultModel ? `${view.defaultProvider}/${view.defaultModel}` : null;
    const badge = h(
      'div',
      'provider-banner',
      h('span', 'status ok', tr(`内置 Pi SDK ${view.sdkVersion}`, `Embedded Pi SDK ${view.sdkVersion}`)),
      h('span', 'hint', defaultRef
        ? tr(`当前默认：${defaultRef}`, `Default: ${defaultRef}`)
        : tr('无需单独安装 Pi agent，填写任意服务商 API Key 即可开箱使用。', 'No external Pi agent required. Add any provider API key below to start.')),
    );

    const existingList = view.providers.length
      ? lines(
          ...view.providers.map((p) => {
            const isDefault = view.defaultProvider === p.id;
            const meta = [
              p.keyPreview ? `Key ${p.keyPreview}` : p.authType === 'oauth' ? 'OAuth' : tr('未填 Key', 'No key'),
              `${p.models.length} ${tr('个模型', 'models')}`,
              isDefault && tr('默认服务商', 'Default'),
            ].filter(Boolean).join(' · ');
            return line(
              `${p.name} (${p.id})`,
              meta,
              writable && h(
                'div',
                'tools',
                button('small', tr('编辑', 'Edit'), () => {
                  editing = p;
                  draw(state);
                }),
                confirmed('small danger', tr('删除', 'Remove'), tr('确认删除', 'Confirm'), async () => {
                  const next = await api<PiProvidersView>(`${providersEndpoint}/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
                  if (editing?.id === p.id) editing = null;
                  draw(next);
                  await onChanged();
                  toast(tr('已移除服务商', 'Provider removed'));
                }),
              ),
            );
          }),
        )
      : h('p', 'hint', tr('尚未配置模型服务商。在下方选择预设并填入 API Key，保存后即可直接对话。', 'No model providers configured yet. Choose a preset and enter your API key below.'));

    if (!writable) {
      root.replaceChildren(group(tr('模型服务商（内置 Pi SDK）', 'Model providers (Embedded Pi SDK)'), '', badge, existingList));
      return;
    }

    const firstPreset = view.presets[0]!;
    const activePreset = editing ? view.presets.find((p) => p.id === editing!.id) : firstPreset;
    const presetOptions: [string, string][] = [
      ...view.presets.map((p): [string, string] => [p.id, p.name]),
      ['custom', tr('自定义 OpenAI 兼容服务', 'Custom OpenAI-compatible')],
    ];
    let selectedPresetId = editing ? (activePreset?.id ?? 'custom') : firstPreset.id;

    const idInput = Object.assign(h('input'), {
      type: 'text',
      value: editing?.id ?? activePreset?.id ?? 'custom',
      placeholder: 'deepseek',
      autocomplete: 'off',
    });
    const nameInput = Object.assign(h('input'), {
      type: 'text',
      value: editing?.name ?? activePreset?.name ?? '',
      placeholder: 'DeepSeek',
      autocomplete: 'off',
    });
    const urlInput = Object.assign(h('input'), {
      type: 'url',
      value: editing?.baseUrl ?? activePreset?.baseUrl ?? '',
      placeholder: 'https://api.deepseek.com/v1',
      autocomplete: 'off',
    });
    const apiSelect = select(
      tr('API 协议', 'API protocol'),
      [
        ['openai-completions', 'OpenAI Chat Completions'],
        ['openai-responses', 'OpenAI Responses'],
        ['anthropic-messages', 'Anthropic Messages'],
        ['google-generative-ai', 'Google Gemini'],
      ],
      editing?.api ?? activePreset?.api ?? 'openai-completions',
      () => {},
    );
    const keyInput = Object.assign(h('input'), {
      type: 'password',
      value: '',
      placeholder: editing?.hasKey
        ? tr('留空保持当前 API Key 不变', 'Leave blank to keep existing API key')
        : (activePreset?.placeholderKey ?? 'sk-...'),
      autocomplete: 'new-password',
    });
    const modelsInput = Object.assign(h('input'), {
      type: 'text',
      value: (editing?.models ?? activePreset?.models ?? []).map((m) => m.id).join(', '),
      placeholder: 'deepseek-chat, deepseek-reasoner',
      autocomplete: 'off',
    });
    const setDefaultInput = Object.assign(h('input'), {
      type: 'checkbox',
      checked: !defaultRef || editing?.id === view.defaultProvider,
    });

    const presetSelect = select(tr('服务商预设', 'Provider preset'), presetOptions, selectedPresetId, (nextId) => {
      selectedPresetId = nextId;
      const found = view.presets.find((p) => p.id === nextId);
      if (found) {
        idInput.value = found.id;
        nameInput.value = found.name;
        urlInput.value = found.baseUrl;
        apiSelect.value = found.api;
        modelsInput.value = found.models.map((m) => m.id).join(', ');
        keyInput.placeholder = found.placeholderKey;
      } else {
        idInput.value = '';
        nameInput.value = '';
        urlInput.value = '';
        apiSelect.value = 'openai-completions';
        modelsInput.value = '';
        keyInput.placeholder = 'sk-...';
      }
    });

    const saveBtn = action('primary', editing ? tr('更新服务商', 'Update provider') : tr('保存并启用', 'Save provider'), async () => {
      const models = modelsInput.value
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const next = await api<PiProvidersView>(providersEndpoint, {
        body: {
          id: idInput.value.trim(),
          name: nameInput.value.trim(),
          baseUrl: urlInput.value.trim(),
          api: apiSelect.value,
          ...(keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {}),
          models,
          setDefault: setDefaultInput.checked,
        },
      });
      editing = null;
      draw(next);
      await onChanged();
      toast(tr('模型服务商已保存，可直接使用内置 Pi SDK 对话', 'Provider saved. Ready to chat with embedded Pi SDK.'));
    });

    const cancelEdit = editing
      ? button('small', tr('取消编辑', 'Cancel'), () => {
          editing = null;
          draw(state);
        })
      : null;

    const importBtn =
      view.canImportUserPi && data.meta?.you.device === 'local'
        ? action('', tr('从本机 ~/.pi/agent 导入', 'Import from ~/.pi/agent'), async () => {
            const next = await api<PiProvidersView>(`${providersEndpoint}/import`, { method: 'POST', body: {} });
            draw(next);
            await onChanged();
            toast(tr('已从 ~/.pi/agent 导入模型与密钥配置', 'Imported providers from ~/.pi/agent'));
          })
        : null;

    const formBox = h(
      'div',
      'provider-form',
      h('div', 'model-fields',
        !editing ? h('label', '', tr('快速预设', 'Preset'), presetSelect) : null,
        h('label', '', tr('服务商 ID', 'Provider ID'), idInput),
        h('label', '', tr('显示名称', 'Display name'), nameInput),
        h('label', '', tr('Base URL', 'Base URL'), urlInput),
        h('label', '', tr('API 协议', 'API protocol'), apiSelect),
        h('label', '', tr('API Key', 'API Key'), keyInput),
      ),
      h('label', 'provider-models-field', tr('模型列表（逗号分隔，第一个将作为默认模型）', 'Model IDs (comma-separated; first is default)'), modelsInput),
      h('label', 'provider-default-check', setDefaultInput, h('span', '', tr('设为默认模型服务商', 'Set as default provider'))),
      h('div', 'tools', saveBtn, cancelEdit, importBtn),
    );

    const formDetails = h(
      'details',
      'provider-editor',
      h('summary', '', editing ? tr(`正在编辑：${editing.name}`, `Editing: ${editing.name}`) : tr('添加或配置模型服务商', 'Add or configure a model provider')),
      formBox,
    );
    if (editing || view.providers.length === 0) formDetails.open = true;

    root.replaceChildren(
      group(tr('模型服务商与 API Key（内置 Pi SDK）', 'Model providers & API keys (Embedded Pi SDK)'), '', badge, existingList, formDetails),
    );
  };

  draw(initial);
  return root;
}

function settings(initial:View){
  const panel=h('div','model-policy');
  let saved=initial;
  const draw=(view:View)=>{
    const open=new Set(Array.from(panel.querySelectorAll('details[open]'),el=>el.id));
    const inherited=tr('继承上级','Inherit');
    async function change(key:string,field:string,value:string){
      const policy=structuredClone(view.policy),entry={...policy[key],[field]:value};
      if(!value) Reflect.deleteProperty(entry,field);
      if(Object.keys(entry).length) policy[key]=entry; else delete policy[key];
      panel.inert=true;
      try { draw(await api<View>(endpoint,{body:{policy,version:saved.version,preview:true}})); }
      catch (err) { toast(err instanceof Error ? err.message : tr('无法预览该模型配置，请刷新后重试','Could not preview model settings. Please refresh and retry.')); }
      finally {panel.inert=false;}
    }
    function row(key:string){
      const choice=view.policy[key],title=label(key),op=view.operations.find(o=>o.id===key);
      const model=choice?.model??op?.model??view.policy.global?.model??view.defaults;
      const levels=view.models.find(m=>m.ref===model)?.levels??[];
      const models:[string,string][]=[['',key==='global'?`${label('default')} · ${view.defaults??tr('未指定','Unset')}`:inherited],...view.models.map((m):[string,string]=>[m.ref,m.ref])];
      if(choice?.model&&!models.some(([id])=>id===choice.model))models.push([choice.model,choice.model]);
      const modes:[string,string][]=levels.length===1 && !choice?.thinking
        ? [['',tr(`固定档位 · ${levels[0]}`,`Fixed · ${levels[0]}`)]]
        : [['',key==='global'?tr('沿用现有设置','Keep current settings'):inherited],['auto',tr('自动','Automatic')],['default',tr('跟随模型默认','Model default')],...levels.map((l):[string,string]=>[l,l])];
      if(choice?.thinking&&!modes.some(([id])=>id===choice.thinking))modes.push([choice.thinking,choice.thinking]);
      const reasoning=tr('推理强度','Reasoning');
      const field=(name:string,options:[string,string][],current:string,prop:string)=>{
        const input=select(title===name?title:title+' '+name,options,current,v=>change(key,prop,v));
        input.disabled=!view.writable || (prop==='thinking' && levels.length===1 && !choice?.thinking);
        return h('label','',name,input);
      };
      const old=saved.operations.find(o=>o.id===key);
      const effective=(v:NonNullable<typeof op>)=>`${v.model??label('default')} (${label(v.modelSource)}) · ${v.thinking??label('default')} (${label(v.thinkingSource)})`;
      const globalSummary=key==='global' ? view.operations.find(o=>o.id==='talk.answer') : undefined;
      return h('div','model-rule',key!=='global'&&h('strong','',key.includes('.')?title:tr('分组默认','Group default')),
        h('div','model-fields',field(key==='global'?title:tr('模型','Model'),models,choice?.model??'','model'),field(reasoning,modes,choice?.thinking??'','thinking')),
        globalSummary&&h('p','hint',tr(`当前生效：${globalSummary.model??label('default')} · 推理强度 ${globalSummary.thinking??label('default')}`,`Active: ${globalSummary.model??label('default')} · reasoning ${globalSummary.thinking??label('default')}`)),
        op&&h('p','hint',old&&effective(old)!==effective(op)?`${effective(old)} → `:'',effective(op)),
        op?.limitation&&h('p',op.fixed?'form-error':'hint',op.fixed?op.limitation:tr(`提示：${op.limitation}（当前已自动使用 ${op.thinking??''}）`,`Note: ${op.limitation} (using ${op.thinking??''})`)));
    }
    const advanced=h('details','',h('summary','',tr('专业设置','Advanced settings')));
    advanced.id='model-advanced';advanced.open=open.has(advanced.id);
    for(const scene of new Set(view.operations.map(o=>o.scene))){
      const section=h('details','',h('summary','',label(scene)),row(scene),...view.operations.filter(o=>o.scene===scene).map(o=>row(o.id)));
      section.id='model-'+scene;section.open=open.has(section.id);advanced.append(section);
    }
    const dirty=JSON.stringify(view.policy)!==JSON.stringify(saved.policy);
    const save=action('primary',tr('保存设置','Save settings'),async()=>{
      panel.inert=true;
      try {saved=await api<View>(endpoint,{body:{policy:view.policy,version:saved.version}});draw(saved);toast(tr('下次请求生效','Applies to the next request'));}
      catch (err) { toast(err instanceof Error ? err.message : tr('保存失败，配置可能已更新，请刷新重试','Could not save settings. Please refresh and retry.')); }
      finally {panel.inert=false;}
    });
    save.disabled=view.operations.some(o=>o.fixed&&o.limitation);
    const controls=h('div','policy-actions',save,action('small',tr('放弃更改','Discard changes'),()=>draw(saved)));
    const blockingIssues=view.operations.filter(o=>o.fixed&&o.limitation);
    const warning=blockingIssues.length?h('p','form-error',tr(`${blockingIssues.length} 项固定配置存在冲突，展开专业设置查看原因。`,`${blockingIssues.length} fixed overrides have conflicts. See advanced settings for details.`)):null;
    panel.replaceChildren(group('',view.writable?tr('已有的专项设置会保留。展开专业设置可查看各项实际选择。','Existing overrides are preserved. Expand advanced settings to see which models apply.'):tr('此设备只能查看设置。','This device has read-only access.'),row('global'),warning),advanced);
    if(view.writable&&dirty)panel.append(controls);
  };
  draw(initial);return panel;
}
export const engines:Section={
  id:'engines',
  group:'skills',
  title:()=>tr('模型','Models'),
  mount(host){
    const providerSlot = h('div');
    const policySlot = h('div');
    host.append(providerSlot, policySlot);
    const policyBox = loaded(policySlot, () => api<View>(endpoint), settings);
    const providerBox = data.meta?.you.scope === 'full'
      ? loaded(
          providerSlot,
          () => api<PiProvidersView>(providersEndpoint).catch(() => null),
          (view) => (view ? providersPanel(view, true, () => policyBox.reload()) : null),
        )
      : null;
    return {
      destroy() {
        providerBox?.destroy();
        policyBox.destroy();
      },
    };
  },
};
