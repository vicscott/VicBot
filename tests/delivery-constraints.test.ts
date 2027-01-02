import { expect, test } from 'bun:test';
import { chatDelivery, constrainedOutput, outputInstruction, outputRequest, recapMismatch, turnOutput, unwrapChatDelivery } from '../src/answer/output-request';
import { sanitizeDeliveredText } from '../src/answer/presentation';
import { coverageInstruction, coverageProblem, readRequirements } from '../src/engine/delivery-coverage';
import { normalize } from '../src/engine/verdict';

test('explicit bare counts omit a unit without changing other count requests',()=>{
  const ask='那通过的呢，就说数字';
  const req={countOnly:'就说数字'};
  expect(constrainedOutput('63份',req,false,ask)).toBe('63');
  expect(constrainedOutput('63份',{countOnly:'只说份数'},false,'只说份数')).toBe('63份');
  expect(constrainedOutput('63%',req,false,ask)).toBeNull();
  expect(constrainedOutput('63或64',req,false,ask)).toBeNull();
  expect(constrainedOutput('63份',req,false,'别就说数字')).toBe('63份');
});

test('a new answer length ceiling needs its own instruction, and survives replay',()=>{
  const calculation='Show the formula and round to 3 decimal places.';
  expect(outputRequest({maxChars:3,lines:1},calculation)).toEqual({lines:1});
  expect(outputRequest({maxWords:3,lengthSource:'at most 3 words'},calculation)).toBeUndefined();
  const limits=outputRequest({maxChars:24,lengthSource:'最多24字'},'保留两位小数，最多24字');
  expect(limits).toEqual({maxChars:24});
  expect(outputRequest(limits)).toEqual({maxChars:24});
  expect(outputRequest({maxWords:5,lengthSource:'Five words at most'},'Five words at most.')).toEqual({maxWords:5});
});

test('a fragment of a quantity instruction does not justify an invented length limit',()=>{
  const quantityOnly='只给出本周的总量', message=`${quantityOnly}，保留 2 位小数。`;
  expect(outputRequest({quantityOnly,maxChars:5,lengthSource:'只给出'},message)).toEqual({quantityOnly});
  expect(outputRequest({quantityOnly,maxChars:5,lengthSource:'最多15字'},message+'最多15字。')).toEqual({quantityOnly});
  expect(outputRequest({quantityOnly,maxChars:15,lengthSource:'最多15字'},message+'最多15字。')).toEqual({quantityOnly,maxChars:15});
});

test('a card unit constrains only a count bound to the supplied material',()=>{
  const ask='已分发 53 盒，退回 7 盒，给净数量。';
  const rules={countUnit:'盒'};
  expect(outputInstruction(rules,ask)).toContain('盒');
  expect(constrainedOutput('46',rules,false,ask)).toBeNull();
  expect(constrainedOutput('46 人',rules,false,ask)).toBeNull();
  expect(constrainedOutput('46 盒',rules,false,ask)).toBe('46 盒');
  expect(constrainedOutput('46盒。',rules,false,ask)).toBe('46盒。');
  expect(constrainedOutput('46盒',rules,false,'下一题')).toBeNull();
});

test('a single rounded quantity keeps its request across rework without requiring a recap',()=>{
  const quote='只给出预计体积，保留两位小数',ask=`原有 90 升，增加 12.5%。${quote}。`;
  const rules=outputRequest({quantityOnly:quote,repeatNumbers:quote,lines:1},ask)!;
  expect(rules).toEqual({quantityOnly:quote,lines:1});
  expect(turnOutput(JSON.stringify(rules))).toEqual(rules);
  expect(constrainedOutput('101.25 升',rules,false,ask)).toBe('101.25 升');
  expect(constrainedOutput('90 升，增加 12.5%。',rules,false,ask)).toBeNull();
  expect(constrainedOutput('101.25 升',rules,false,'另一个请求')).toBeNull();
  expect(outputRequest({quantityOnly:'101.25'},ask)).toBeUndefined();
});

test('a single stray closing tag after a bare count is excluded from the copyable answer',()=>{
  expect(chatDelivery('  ','只复述这组数')).toBeNull();
  expect(chatDelivery('37</final>','只报人数')).toBe('37');
  expect(chatDelivery('28 人</final>','只报人数')).toBe('28 人');
  expect(chatDelivery('37</final>','请照抄 37</final>')).toBe('37</final>');
  expect(chatDelivery('`37</final>`','给出代码')).toBe('`37</final>`');
});

test('a verbatim numeric recap cannot silently add a derived result or omit a repeated field',()=>{
  const ask='登记 150 份，回收 95 份，缺签 5 份，重复 5 份。只复述这四个数及含义。';
  const rules=outputRequest({repeatNumbers:'只复述这四个数及含义'},ask);
  expect(rules).toBeDefined();
  const correct='登记 150，回收 95，缺签 5，重复 5。';
  expect(constrainedOutput(correct,rules!,false,ask)).toBe(correct);
  for(const body of [correct+'有效 85。','登记 150，回收 95，缺签 5。',correct.replace('95','-95')])
    expect(constrainedOutput(body,rules!,false,ask)).toBeNull();
  expect(constrainedOutput(correct,rules!,false,'另一个问题')).toBeNull();
  expect(outputRequest({repeatNumbers:'旧问题'},ask)).toBeUndefined();
});

test('a repeat directive cannot become part of the delivered data even with the correct numbers',()=>{
  for(const [ask,phrase,correct] of [
    ['第 4 次，入库 86 包。仅复述这条，原表不改。','仅复述这条，原表不改。','第 4 次，入库 86 包。'],
    ['Repeat only this entry: batch 5, returned 63 units.','Repeat only this entry','Batch 5, returned 63 units.'],
    ['请照原顺序复述。签收 12 箱，退回 2 箱。','请照原顺序复述','签收 12 箱，退回 2 箱。'],
  ] as const){
    const request=outputRequest({repeatNumbers:phrase},ask)!;
    expect(constrainedOutput(correct,request,false,ask)).toBe(correct);
    expect(constrainedOutput(ask,request,false,ask)).toBeNull();
    expect(recapMismatch(request,ask,ask)).toContain('instruction');
    expect(recapMismatch(request,ask,ask)).not.toContain(phrase);
    expect(recapMismatch(request,ask,correct)).toBeNull();
  }
  // A repeated phrase can also be a literal label in the data.
  const quoted='第 3 题题名“请复述”，字数 15。请复述。';
  const answer='第 3 题题名“请复述”，字数 15。';
  expect(constrainedOutput(answer,{repeatNumbers:'请复述'},false,quoted)).toBe(answer);
});

test('numeric recap feedback identifies the exact extra and missing literals, including a repeated value',()=>{
  const ask='期次 D7，登记 115 份，提交 81 份，无效 7 份。请复述。';
  const request=outputRequest({repeatNumbers:'请复述',language:'zh'},ask)!;
  const instruction=outputInstruction(request,ask);
  expect(instruction).toContain('["7","115","81","7"]');
  const extra=recapMismatch(request,ask,'<delivery>期次 D7，登记 115 份，提交 81 份，无效 7 份。有效 74 份。</delivery>');
  expect(extra).toContain('extra ["74"]');
  expect(recapMismatch(request,ask,'期次 D7，登记 115 份，提交 81 份。')).toContain('missing ["7"]');
  expect(recapMismatch(request,ask,'期次 D7，登记 115 份，提交 81 份，无效 7 份。')).toBeNull();
  expect(recapMismatch(request,'另外的内容 15、28','另一个回答')).toBeNull();
  expect(outputInstruction(request,'另外的内容 15、28')).not.toContain('["15"');
});

test('an earlier format instruction cannot leak a delivery envelope into an unconstrained chat reply',()=>{
  const wrapped='<delivery> 旁注已收到。 </delivery>';
  expect(unwrapChatDelivery(wrapped,'复述本轮旁注')).toBe('旁注已收到。');
  expect(unwrapChatDelivery(wrapped,'请引用 <delivery> 标签')).toBe(wrapped);
  for(const text of ['prefix '+wrapped,wrapped+' suffix',wrapped+wrapped,'`'+wrapped+'`','<delivery></delivery>'])
    expect(unwrapChatDelivery(text,'请照录')).toBe(text);
});

test('a repeated delivery followed by an untagged pass is shown once, without treating JSON as authority',()=>{
  const ask='签到改为 83，其余不变。';
  const body='活动 G6，报名 96 人，签到 83 人。';
  const tag=`<delivery>${body}</delivery>`;
  const pass=JSON.stringify({decision:'pass',reason:'字段已核实'});
  const lead=`已更新：${body}`;
  for(const suffix of ['',` ${pass}`,`\n${pass}`]){
    expect(unwrapChatDelivery(lead+tag+suffix,ask)).toBe(lead);
    expect(unwrapChatDelivery(tag+suffix,ask)).toBe(body);
  }
  for(const example of ['`'+tag+'`','```xml\n'+tag+'\n```',lead+tag+' {"decision":"pass","amount":55}'])
    expect(unwrapChatDelivery(example,'引用 <delivery> 的示例')).toBe(example);
  for(const mismatch of ['183<delivery>83</delivery>', '昨天 84。'+lead+tag, tag+' {"decision":"pass",',tag+tag])
    expect(chatDelivery(mismatch,ask)).toBeNull();
});

test('the requested content alone is delivered and invalid counts never cut sentences or rows',()=>{
  const req = outputRequest({language:'en',sentences:1,maxWords:12})!;
  const answer='ROC-AUC of 0.94 and balanced accuracy cannot establish a ranking.';
  expect(constrainedOutput(`<delivery>${answer}</delivery>\n补充说明`,req)).toBe(answer);
  expect(constrainedOutput(`${answer} This is a second sentence.`,req)).toBeNull();
  expect(constrainedOutput(answer,{maxWords:3})).toBeNull();
  expect(constrainedOutput('这些指标的定义、评价尺度与应用场景不同，不能据此判断模型优劣。',req)).toBeNull();
  expect(constrainedOutput(answer,{language:'zh'})).toBeNull();
  expect(constrainedOutput('甲\n乙\n丙',{lines:3})).toBe('甲\n乙\n丙');
  const short={lines:1,maxChars:2,language:'zh' as const};
  expect(constrainedOutput('<delivery>收到。</delivery>',short,false,'其他数字不变，先回复收到。')).toBe('收到');
  expect(constrainedOutput('<delivery>收到。</delivery>',short,false,'请返回“收到”')).toBe('收到');
  expect(constrainedOutput('是的。',short,false,'请返回“收到”')).toBeNull();
  expect(constrainedOutput('收到？',short,false,'请返回“收到”')).toBeNull();
  expect(constrainedOutput('收到。',short)).toBeNull();
  expect(constrainedOutput('甲\n\n丙',{lines:3})).toBeNull();
  const oneZh = outputRequest({language:'zh',sentences:1})!;
  const draftAsk = '请压缩成一句给导师的严谨短句草稿，只写一句。';
  expect(constrainedOutput('草稿：\n\n「全部 200 名参与者的满意度为 60%，完成全部回访的 50 人为 80%，两者口径不同。」',oneZh,false,draftAsk)).toBeNull();
  expect(constrainedOutput('草稿：全部 200 名参与者的满意度为 60%，完成全部回访的 50 人为 80%，两者口径不同。',oneZh,false,draftAsk)).toBeNull();
  expect(constrainedOutput('「全部 200 名参与者的满意度为 60%，完成全部回访的 50 人为 80%，两者口径不同。」',oneZh,false,draftAsk)).toBeNull();
  expect(constrainedOutput('全部 200 名参与者的满意度为 60%，而完成全部回访的 50 人为 80%，两者统计口径不同。',oneZh,false,draftAsk))
    .toBe('全部 200 名参与者的满意度为 60%，而完成全部回访的 50 人为 80%，两者统计口径不同。');
  expect(constrainedOutput(answer,{},true)).toBeNull();
  expect(constrainedOutput(`notes\n<delivery>${answer}</delivery>\nlog`,{lines:1},true)).toBe(answer);
  expect(constrainedOutput('<delivery>甲\n乙</delivery>',{lines:1},true)).toBeNull();
  expect(constrainedOutput('<delivery>ok</delivery><delivery>no</delivery>',req)).toBeNull();
  expect(outputRequest({lines:0})).toBeUndefined();
  expect(turnOutput('{"lines":2,"write":true}')).toBeUndefined();
});

test('a request for one count blocks a derivation and expires when the question changes',()=>{
  const question='补上原表，只给有效份数。';
  const rules=outputRequest({countOnly:'只给有效份数'},question)!;
  expect(rules).toEqual({countOnly:'只给有效份数'});
  expect(constrainedOutput('有效反馈 = 回收 120 − 无效 6 = 114 份。',rules,false,question)).toBeNull();
  for (const answer of ['114 份','114','114份。','114 responses']) expect(constrainedOutput(answer,rules,false,question)).toBe(answer);
  for (const answer of ['收到','114.6','5 + 109','114 份，约 80%','114\n份']) {
    expect(constrainedOutput(answer,rules,false,question)).toBeNull();
  }
  expect(outputRequest({countOnly:'上一条',lines:1},question)).toEqual({lines:1});
  expect(constrainedOutput('114',rules,false,'新的问题')).toBeNull();
});

test('a requested percentage cannot contradict its own fraction, even for a derived count',()=>{
  const ask='登记比例是多少？百分比保留一位小数。';
  const rules=outputRequest({percentRequest:'百分比保留一位小数'},ask)!;
  expect(rules).toEqual({percentRequest:'百分比保留一位小数'});
  const check=(reply:string)=>constrainedOutput(reply,rules,false,ask);
  expect(check('纳入 142 条占登记 157 条的比例为 142/157 ≈ 78.4%。')).toBeNull();
  expect(check('142/157 ≈ 90.4%。')).toBe('142/157 ≈ 90.4%。');
  expect(check('90.4%')).toBe('90.4%');
  expect(check('1/8 = 13%')).toBe('1/8 = 13%');
  expect(check('1/8 = 12%')).toBeNull();
  expect(check('1÷0 = 0%')).toBeNull();
  expect(check('0/7=0.00％')).toBe('0/7=0.00％');
  expect(check('1/3=33.3%，2/3=66.6%')).toBeNull();
  expect(constrainedOutput('用户原文 1/8=20%',{})).toBe('用户原文 1/8=20%');
});

test('a stray empty verifier suffix does not reach normal prose or alter quoted code',()=>{
  expect(sanitizeDeliveredText('比较两组。\n\n<verifier>\n</verifier>')).toBe('比较两组。');
  const code='```xml\n<verifier></verifier>\n```';
  expect(sanitizeDeliveredText(code,{preserveCode:true})).toBe(code);
});

test('a replacement value must not suppress the requested field name',()=>{
  const ask='第二项改为 157，给出名称和新数值。';
  const req={echoNumber:'157',echoLabel:'入组数'};
  expect(outputInstruction({echoNumber:'157'},ask)).not.toContain('Return only echoNumber');
  expect(outputInstruction(req,ask)).toContain('入组数');
  for(const text of ['157','入组数 158','总人数 157','入组数 105 → 157'])expect(constrainedOutput(text,req,false,ask)).toBeNull();
  expect(constrainedOutput('入组数 157',req,false,ask)).toBe('入组数 157');
  expect(outputRequest(req,ask)).toBeUndefined();
});

test('an explicit request for the replacement number rejects an acknowledgement or a different amount',()=>{
  const ask='Use 88 for this turn, show just that value';
  const req={echoNumber:'88'};
  expect(constrainedOutput('收到',req,false,ask)).toBeNull();
  expect(constrainedOutput('120',req,false,ask)).toBeNull();
  expect(constrainedOutput('120 → 88',req,false,ask)).toBeNull();
  expect(constrainedOutput('88',req,false,ask)).toBe('88');
  expect(constrainedOutput('88',req,false,'Next message')).toBeNull();
  expect(outputRequest({echoNumber:'88'},ask)).toBeUndefined();
});

test('an instruction clause is not the literal acknowledgement, and independent limits still apply', () => {
  const ask = '把 60 人更正为 55 人，补充相对增幅，保留读书节这个限制。仍在 100 字以内，只给修改后的正文。';
  const req = outputRequest({ maxChars: 100, lengthSource: '仍在 100 字以内', exactReply: '只给修改后的正文' }, ask);
  expect(req).toEqual({ maxChars: 100 });
  const revised = '首月傍晚日均来访人数从40人增至55人，增长37.5%。同期举办了读书节，因此不能将增长都归因于延时。';
  expect(constrainedOutput(`<delivery>${revised}</delivery>`, req!, false, ask)).toBe(revised);
  expect(constrainedOutput('甲'.repeat(101), req!, false, ask)).toBeNull();
  expect(outputRequest({ exactReply: 'Return only the draft' }, 'Rewrite this. Return only the draft.')).toBeUndefined();
  expect(outputRequest({ exactReply: '只给修改后的正文' }, '只回复“只给修改后的正文”。')).toEqual({ exactReply: '只给修改后的正文' });
  expect(outputRequest({ exactReply: '收到' }, '回复：收到。')).toEqual({ exactReply: '收到' });
  expect(outputRequest({ exactReply: 'OK' }, 'Reply only:\nOK')).toEqual({ exactReply: 'OK' });
  expect(outputRequest({ exactReply: '收到' })).toEqual({ exactReply: '收到' });
});

test('verbatim acknowledgement is limited to the current turn and cannot supply a missing answer',()=>{
  const ask='其他数字不变，只回复收到。';
  const req=outputRequest({exactReply:'收到'},ask)!;
  expect(constrainedOutput('收到',req,false,ask)).toBe('收到');
  expect(constrainedOutput('<delivery>收到。</delivery>',req,false,ask)).toBe('收到');
  expect(constrainedOutput('收到，已更正。',req,false,ask)).toBeNull();
  expect(constrainedOutput('收到？',req,false,ask)).toBeNull();
  expect(constrainedOutput('',req,false,ask)).toBeNull();
  expect(constrainedOutput('收到',req,false,'新的问题')).toBeNull();
  expect(outputRequest({exactReply:'未出现',lines:1},ask)).toEqual({lines:1});
  expect(outputRequest({exactReply:'113'},'改为 113')).toBeUndefined();
  expect(outputRequest({exactReply:'<delivery>'},'<delivery>')).toBeUndefined();
  expect(constrainedOutput('Got it.',{exactReply:'Got it'},false,'Reply only “Got it”')).toBe('Got it');
});

test('a single complete request may bind multiple checks without guessing across distinct sources',()=>{
  const goal='一行给出总数和比例，保留两位小数。';
  const tests=['一行含两项结果','比例保留两位小数'];
  const read=(quotes:string[])=>readRequirements({product:'completed',quotes,tests},[goal]);
  expect(read([goal.slice(0,-1)])?.items.map(x=>x.test)).toEqual(tests);
  expect(read(['一行'])).toBeNull();
  expect(read(['上一轮只回复收到',goal])).toBeNull();
  expect(read(['一行','总数','比例'])).toBeNull();
});

test('a generated pass condition cannot turn a tentative formula into a user requirement',()=>{
  const goal='一行给出总数和算式，已计入的小组仍算在内。';
  const parse=(test:string,quote=goal)=>readRequirements({product:'completed',quotes:[quote],tests:[test]},[quote]);
  for(const test of ['结果=193-28+6','193 − 28 ＋ 6 应得到结果','净额 107.5 - 7.5','14 × 2 = 28','１２＋３','按 5/8 得到比例'])
    expect(parse(test)).toBeNull();
  expect(parse('提供最终人数和可核验的算式')).not.toBeNull();
  expect(parse('按 193 - 28 + 6 计算','请按193−28+6计算并注明假设。')).not.toBeNull();
  expect(parse('按 93 - 28 + 6 计算','请按193−28+6计算并注明假设。')).toBeNull();
  expect(parse('使用2024-2025的数据','汇总2024-2025的数据。')).not.toBeNull();
});

test('compact review still needs one independent finding and matching evidence per check',()=>{
  const goal='给出到场总数及算式，迟到者算到场，用一行。';
  const plan=readRequirements({product:'completed',quotes:[goal],tests:['一行','人数','有算式','迟到算到场']},[goal])!;
  const answer='到场 80 人，90−10=80（含迟到 4 人）。';
  const rows=[[1,'met','到场 80 人','单行包含结果及算式'],[2,'met','80 人','扣除缺席后剩八十人'],
    [3,'met','90−10=80','总人数只扣除了缺席的十人'],[4,'met','含迟到 4 人','迟到的四人属于出席者，无需再加']];
  expect(coverageInstruction(plan)).toContain('[id, status, evidence, finding]');
  const check=(items:unknown[])=>coverageProblem(normalize({decision:'pass',reason:'checked',coverage:{form:'completed',items,missing:[]}})?.coverage,plan,answer);
  expect(check(rows)).toBeNull();
  for(const row of [[1,'met','到场 80 人','一行'],[1,'met','缺席 10 人','单行含结果'],[1,'met','80 人'],[2,'met','80 人','未分行']])
    expect(check([row,...rows.slice(1)])).toBeTruthy();
});

test('a bare pass cannot stand in for evidence of the requested deliverable',()=>{
  const goal='填写成绩单，包含正确答案';
  const answer='成绩单：1B，正确答案为 B。';
  const plan = readRequirements({product:'completed',quotes:['填写成绩单','正确答案'],tests:['有作答','含答案']},[goal])!;
  const first={id:1,status:'met',evidence:'1B',finding:'第一题填写了 B'};
  const second={id:2,status:'met',evidence:'正确答案为 B',finding:'第一题答案和作答相符'};
  const coverage={form:'completed',items:[first,second],missing:[]};
  const parsed=normalize({decision:'pass',reason:'checked',coverage});
  const check=(value:unknown)=>coverageProblem(value,plan,answer);
  expect(check(parsed?.coverage)).toBeNull();
  const misplaced = {decision:'pass',reason:'checked',coverage:{form:coverage.form,items:coverage.items}};
  expect(check(normalize({...misplaced,missing:[]})?.coverage)).toBeNull();
  expect(check(normalize(misplaced)?.coverage)).toBeTruthy();
  expect(check(normalize({...misplaced,missing:['未核实']})?.coverage)).toBeTruthy();
  expect(check(normalize({...misplaced,coverage,missing:['未核实']})?.coverage)).toBeTruthy();
  const compact={...coverage,items:coverage.items.map(({id,status,evidence,finding})=>[id,status,evidence,finding])};
  expect(check(compact)).toBeNull();
  compact.items[0]![2]='[exchange-aabbcc001122]';
  expect(check(compact)).toBeTruthy();
  expect(coverageProblem(compact,plan,answer,'[exchange-aabbcc001122] {"met":true}')).toBeNull();
  compact.items[0]![2]='"met":true';
  expect(coverageProblem(compact,plan,answer,'[exchange-aabbcc001122] {"met":true}')).toBeTruthy();
  for (const value of [undefined,{...coverage,items:[]},{...coverage,missing:['得分']},{...coverage,form:'incomplete'},
    ...[[first],[first,first],[first,{...second,id:3}],[first,{...second,status:'unverified'}],
      [first,{...second,status:'contradicted'}],[first,{...second,finding:second.evidence}],
      [first,{...second,evidence:'正确答案为 A'}]].map(items=>({...coverage,items})),
    {...coverage,form:'requested-template'},{...coverage,changesStatus:true}]) expect(check(value)).toBeTruthy();
  expect(coverageProblem(coverage,plan,'## 成绩单\n姓名：待填\n正确答案：未知')).toBeTruthy();
  for (const quotes of [[],['虚构要求'],['填写成绩单','正确答案']]) {
    expect(readRequirements({product:'completed',quotes,tests:['核对']},[goal])).toBeNull();
  }
});
