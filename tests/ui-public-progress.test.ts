import {test,expect} from 'bun:test';
import {visibleProgress} from '../src/progress';
import {executionMessage} from '../src/answer/execution-message';

test('public progress leaves raw arguments, tool names and diagnostics out of the thread',()=>{
  const event={kind:'tool' as const,phase:'start' as const,name:'paper_search',id:'private',input:'unpublished search terms'};
  expect(visibleProgress(event,'zh')).toBe('正在查找文献');
  expect(visibleProgress({...event,name:'bash'},'en')).toBeNull();
  expect(visibleProgress({kind:'notice',text:'internal event'},'zh')).toBeNull();
  expect(visibleProgress({kind:'check',ok:false,check:'judge',checkId:'private',detail:'debug'},'en')).toBe('Checking the deliverables');
  const review='Verification blocked: review unavailable: provider-unavailable';
  expect(executionMessage(review,true)).not.toContain('provider');
  expect(executionMessage(review,true)).toContain('尚未交付');
  expect(executionMessage(review,true)).toContain('“重试验收”');
  expect(executionMessage(review,false)).toContain('Retry verification');
  expect(executionMessage('#t123456789a needs a review verdict',false)).toBe('Verification paused');
});

test('a line-count failure is actionable without the internal escalation protocol',()=>{
  const diagnostic='already escalated once. check "review" failed twice: Host requires exactly 1 nonempty answer line(s). Received 3 line(s). Return only the requested result.';
  for(const zh of [true,false]) {
    const reply=executionMessage(diagnostic,zh);
    expect(reply).toContain(zh?'重试':'Retry');
    expect(reply).not.toMatch(/Host|escalated|check "review"/);
    expect(executionMessage('I saw '+diagnostic,zh)).toBe('I saw '+diagnostic);
  }
});

test('planning diagnostics and historical Host reports are readable in both languages', () => {
  for (const zh of [true, false]) {
    const reason = 'Requirement extraction unavailable (timeout).';
    const message = executionMessage(reason, zh);
    expect(message).toContain(zh ? '超时' : 'timed out');
    expect(message).toContain(zh ? '重试' : 'retry');
    for (const label of ['缺少输入', 'Missing input']) {
      expect(executionMessage(`${label}: ${reason}\n${reason}`, zh)).toBe(message);
    }
    for (const code of ['provider-unavailable', 'provider-failed', 'invalid-output', 'unknown-id', 'invalid-request', 'budget', 'authorization', 'cancelled']) {
      const text = executionMessage(`Requirement extraction unavailable (${code}).`, zh);
      expect(text).not.toMatch(/Requirement extraction unavailable|缺少输入|Missing input|超时|timed out/);
    }
    const question = `Which record contains “${reason}”?`;
    expect(executionMessage(question, zh)).toBe(question);
  }
});
