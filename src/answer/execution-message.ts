import { REQUIREMENT_BINDING_FAILURE, requirementExtractionFailure } from '../engine/requirement-error';

// Older Host rows repeated this exact diagnostic under the wrong label and on the next line.
function extractionCode(reason: string) {
  const newline = reason.indexOf('\n');
  if (newline < 0) return requirementExtractionFailure(reason)?.code;
  const detail = reason.slice(newline + 1);
  const label = reason.slice(0, newline);
  if (label === `缺少输入: ${detail}` || label === `Missing input: ${detail}`) return requirementExtractionFailure(detail)?.code;
}

/** Translate known execution failures at delivery time. The run log keeps the raw diagnosis. */
export function executionMessage(reason: string, zh: boolean): string {
  if (reason.startsWith('timeout: ')) return zh ? '等待模型回答超时。消息已保留，请稍后重试。' : 'The model response timed out. Your message is saved. Try again shortly.';
  if (reason.startsWith('busy: ')) return zh ? '模型服务暂时繁忙。消息已保留，请稍后重试。' : 'The model provider is busy. Your message is saved. Try again shortly.';
  if (reason.startsWith('quota: ')) return zh ? '模型服务的可用额度已用完，任务已暂停。额度恢复后可在这里重试。' : 'The model provider is out of quota. Retry here when the allowance is available again.';
  if (reason.startsWith('auth: ')) return zh ? '模型服务拒绝了访问。请检查模型访问权限，恢复后在这里重试。' : 'The model provider denied access. Check model permissions and retry here when access is restored.';
  if (/^(?:already escalated once\. )?check "review" failed twice: Host requires exactly \d+ nonempty answer line\(s\)\./u.test(reason)) return zh
    ? '回复的行数仍不符合要求，任务已暂停。可以在本对话中重试或调整格式。'
    : 'The reply still has the wrong number of lines. Retry here or change the requested format.';
  if (reason === 'talk-tool-loop') return zh
    ? '工具多次尝试仍未能完成这一步，消息已保留。可以在这里重试或补充资料。'
    : 'Repeated tool attempts could not complete this step. Your message is saved. Retry here or add the missing information.';
  if (reason === 'talk-source-invalid') return zh
    ? '原对话的资料已撤回、已更改或不再可用。任务已暂停。请核对目前可用的资料，再从对话中确认新的任务。'
    : 'The original conversation material was withdrawn, changed or is no longer available. Work has paused. Check the available material before confirming a new task from Talk.';
  if (reason === REQUIREMENT_BINDING_FAILURE) return zh
    ? '我没能把任务中引用的内容或计算依据与原始资料逐项对应。任务已暂停，需要重新核对。'
    : 'I could not match the quoted inputs or calculation to the source material. The task is paused for a recheck.';
  switch (extractionCode(reason)) {
    case 'timeout':
      return zh ? '整理任务要求超时，下载和任务执行都尚未开始。任务已暂停，可直接在本任务中重试，无需重新提交资料。' : 'Processing the task requirements timed out. No download or task work has started. The task is paused; retry here without resending your materials.';
    case 'provider-unavailable':
    case 'provider-failed':
      return zh ? '服务暂时未能处理任务要求。请稍后在本任务中重试。' : 'The service could not process the task requirements. Please retry here later.';
    case 'invalid-request':
    case 'invalid-output':
    case 'unknown-id':
      return zh ? '未能整理出有效的任务要求。请在本任务中重试。' : 'I could not prepare a valid list of requirements. Please retry in this task.';
    case 'authorization':
      return zh ? '当前授权不足，无法整理任务要求。请先检查授权。' : 'I could not process the task requirements with the current permissions. Check authorization before retrying.';
    case 'budget':
      return zh ? '整理任务要求时达到执行限额。请先查看用量。' : 'Processing the requirements reached an execution limit. Check usage before retrying.';
    case 'cancelled':
      return zh ? '整理任务要求的操作已取消。如需继续，可在本任务中重试。' : 'Processing the task requirements was cancelled. You can retry here if needed.';
  }
  if (/^#t[0-9a-f]{10} needs a review verdict$/.test(reason)) return zh ? '验收暂停，等待重试' : 'Verification paused';
  if (reason.startsWith('review unavailable:') || reason.startsWith('Verification blocked: review unavailable:')) {
    return zh ? '验收暂停，结果尚未交付。请在当前任务中选择“重试验收”，无需重新提交资料。' : 'Verification paused before delivery. Choose “Retry verification” in this task. You don’t need to resubmit your materials.';
  }
  if (reason.startsWith('Cannot establish a complete, source-bound requirements list.')) {
    return zh ? '还没能把所有要求和原始说明逐项对上。请在本任务中重试。' : 'I could not match every requirement to your instructions. Please retry in this task.';
  }
  if (reason.startsWith('the harness stream ended without an exit (')) {
    return zh ? '回复传输中断，未发送不完整的内容。可以在本对话中重试。' : 'The response was interrupted. I discarded the partial reply. You can retry here.';
  }
  if (/^(?:stopped: |refused: )?memory changed (?:before|during) execution/i.test(reason)) {
    return zh ? "这一步用到的资料已经变化或无法重新核实。为防止使用旧资料，我已暂停。请在新对话中重新提交问题。"
      : "I paused because I couldn’t verify that the information used by this step was still current. Send the question in a new conversation to use the latest information.";
  }
  if (/^(?:(?:the chair|the Host) filed no plan: |stopped: |handoff #\S+ failed: )?(?:no verdict after one follow-up turn|reviewer returned no verdict)\.?$/i.test(reason.trim())) {
    return zh ? "重试后仍未能核实这一步的结果，任务尚未完成。打开主对话可查看已经完成的内容。"
      : "I couldn’t verify this step after a retry. The task is incomplete. Open the main conversation to see what was completed.";
  }
  if (/^#t[0-9a-f]{10} stopped at its budget$/i.test(reason)) return zh ? "这一步已暂停，请先查看用量。" : "This step paused. Check usage before deciding how to continue.";
  if (/^(?:(?:the chair|the Host) filed no plan:|the (?:chair|Host)'s plan was invalid:|Planning did not return a valid structured plan)/i.test(reason)) {
    return zh ? "没有生成可执行的计划，尚未开始子任务。请重试规划。" : "I couldn’t create a workable plan. No steps started. Please retry planning.";
  }
  if (/^(?:stopped: |refused: )?no authorisation to write\b/i.test(reason)) {
    return zh ? "这项任务只能读取资料，无法保存文件。你可以要求直接在对话中给出内容，或在允许写入的工作目录中创建任务。"
      : "This task can read files but can’t save them. Ask for the content in the conversation, or start a task in a folder where writing is allowed.";
  }
  if (/^(?:budget: )?the task's budget is used up\.?$/i.test(reason.trim())) {
    return zh ? "这一步暂时没有可用额度，已暂停。请先查看其他步骤的用量，再决定是否增加预算。"
      : "This step is paused because no allowance is available. Check usage across the other steps before increasing the budget.";
  }
  if (/^\d+\/\d+ part\(s\) done; parts? .+ blocked; waiting for you$/.test(reason)) {
    const count = reason.split(" ")[0];
    return zh ? `已完成 ${count} 个步骤。请打开暂停的步骤查看原因。` : `${count} steps complete. Open the paused steps to see what needs attention.`;
  }
  return reason;
}
