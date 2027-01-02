import "./thread.css";
import { workState } from "../../work-state";
import type { OutboxItem } from "../../outbox";
import type { Quote, ThreadRow } from "../../../src/types";
import { copyToClipboard, linkifyText, markdown } from "../../markdown";
import { act, api, restoreScroll } from "../../core/connection";
import type { memoryLinks } from '../../../src/home-continuation';
import { button, clock, errorText, h, icon, iconButton, patch, toast, tr, when, type Entry } from "../../core/dom";
import type { View } from "../../core/feature";
import { action, ask } from "../../core/kit";
import { openAt, openMessage, wantedIn } from "../../core/open";
import { go, href } from "../../core/router";
import { awaitingReply, cancelSaved, discard, pendingActive, retry, sending, waiting } from "../../core/send";
import { acknowledgeVisible, tracksReads, addressOf, bodyOf, busy, conversationOfTask, data, historyOf, loadHistory, onMessage, partKey, partTitle, plain, readable, rowsOf, subscribe, taskOf, titleOf } from "../../core/store";
import { worldOf } from "../../core/world";
import { downloadFile, openReader } from "../library/reader";
import { doiAction } from "./doi";
import { answerNode } from "./answer";
import { cardNode } from "./card";
import { draftNewTalk, type Composer } from "./composer";
import { fileNote, freeFiles } from "./files";
import { imageNote, keywordNote, routingNote } from "./notes";

/** A silence this long makes the next message's time worth showing. */
const GAP = 30 * 60_000;
/** The engine's own start line repeats what the live indicator already says. */
const STARTED = /^Started #t[0-9a-f]{10}: /;

const toTask = Object.assign((id: string) => go(...addressOf(conversationOfTask(id))), { label: (id: string) => titleOf(conversationOfTask(id)) });

/** The words marked inside one message, if any. */
function marked(inside: HTMLElement): string {
  const selection = getSelection();
  return selection?.rangeCount && inside.contains(selection.getRangeAt(0).commonAncestorContainer) ? selection.toString().trim() : "";
}

function quoteNode(quote: Quote): HTMLElement {
  const node = h("button", "quote", plain(quote.text));
  node.type = "button";
  node.title = tr("看原来的消息", "Go to that message");
  node.onclick = () => void openMessage(quote.rowId).catch((err) => toast(errorText(err)));
  return node;
}

function messageTools(row: ThreadRow, words: HTMLElement, text: string, composer: Composer | null): HTMLElement {
  const copy = iconButton("copy", tr("复制", "Copy"), async () => {
    if (!(await copyToClipboard(marked(words) || text))) return toast(tr("没能复制，请选中文字后手动复制。", "Copying failed. Select the text and copy it by hand."));
    copy.replaceChildren(icon("check"));
    setTimeout(() => copy.replaceChildren(icon("copy")), 1500);
  });
  const quote = composer && data.meta?.you.scope !== "notify" ? iconButton("quote", tr("引用。先选中文字，就只引用那一段", "Quote. Select some words first to quote only those"), () => {
    composer.quote({ rowId: row.id, author: row.author, taskId: row.taskId, text: marked(words) || text });
    getSelection()?.removeAllRanges();
  }) : null;
  const tools = h("div", "msg-tools", copy, quote);
  if (composer && quote && row.author==='host' && row.kind==='report') {
    const revise = (revision:'answer'|'verify',prompt:string) => {
      if (!composer.empty()) return toast(tr('请先处理输入框里的草稿。','Finish your draft first.'));
      composer.quote({rowId:row.id,author:row.author,taskId:row.taskId,text:row.text,revision});
      composer.put({text:prompt});
      composer.focus();
    };
    tools.append(
      button('small',tr('重新回答','Answer again'),()=>revise('answer',tr('请重新回答这条回复对应的原问题，不重复执行原操作。','Answer the original question again without repeating prior actions.'))),
      button('small',tr('补充查证','Check sources'),()=>revise('verify',tr('请结合我的笔记和已授权材料重新查证这条回答，说明依据和未查到的内容。','Recheck this answer against my notes and authorized material. Identify sources and any gaps.'))),
    );
  }
  // Pressing one must not clear the words that were just marked for it.
  tools.onmousedown = (event) => event.preventDefault();
  return tools;
}

function rowNode(row: ThreadRow, composer: Composer | null): HTMLElement {
  const mine = row.author === "person";
  const card = row.cardId ? data.cards.get(row.cardId) : undefined;
  const time = h("time", "", clock(row.ts));
  time.dateTime = new Date(row.ts).toISOString();
  const head = h("header", "who", h("span", "", mine ? tr("你", "You") : "VicBot"), time);
  const text = bodyOf(row);
  if (row.kind === "status") return h("li", "msg note", head, h("p", "", readable(text)));
  if (row.kind === "card") return h("li", "msg vic", head, card ? cardNode(card) : h("p", "", readable(text)));
  if (mine) {
    const files = (row.attachments ?? []).map((file) => {
      const node = h("button", "file", file.index ? `${file.index}. ${file.name}` : file.name, h("small", "", fileNote(file)));
      node.type = "button";
      // Only a PDF has pages of text to read here. Anything else opens in what the person has for it.
      node.onclick = () => (file.pages ? openReader(file) : void downloadFile(file.id, file.name));
      return node;
    });
    const said = h("div", "said", linkifyText(text));
    const lookup = data.meta?.you.scope === 'full' && !row.quote && !files.length ? doiAction(row.text) : null;
    return h("li", "msg me", head, h("div", "bubble", row.quote && quoteNode(row.quote), said, files.length > 0 && h("div", "files", ...files)), lookup, imageNote(row), routingNote(row), messageTools(row, said, text, composer));
  }
  const answer = answerNode(row, toTask);
  const node = h("li", "msg vic", head, answer.node, keywordNote(row), messageTools(row, answer.node, answer.text, composer));
  if (row.traceId) node.dataset.trace = row.traceId;
  return node;
}

/** Everything about a message that can change after it was first drawn. */
function sigOf(row: ThreadRow): string {
  const cut = row.kind === "report" && row.taskId && row.text.endsWith("…") ? data.tasks.get(row.taskId)?.result?.length : 0;
  return [data.meta?.you.scope, row.kind, row.text.length, cut, row.cardId && data.cards.get(row.cardId)?.status, row.keywords?.status, row.imageText?.length, row.frame?.taskId, row.frame?.alt && data.tasks.has(row.frame.alt)].join("|");
}

const WAIT: Record<OutboxItem["state"], () => string> = {
  sending: () => tr("正在送出", "Sending"),
  pending: () => tr("还没发出去", "Not sent yet"),
  uncertain: () => tr("没有收到送达确认。消息可能已保存，点“重试”可避免重复发送。", "Delivery is unconfirmed. Your message may already be saved. Use Retry to avoid duplicates."),
  rejected: () => tr("没有被接受", "Not accepted"),
  blocked: () => tr("这条消息属于另一台设备，不会自动重发", "This message belongs to another device and will not be sent again"),
};

async function takeBack(item: OutboxItem, composer: Composer): Promise<void> {
  const { text, quote, attachments } = item.payload as OutboxItem["payload"] & { quote?: { rowId: number; text: string }; attachments?: string[] };
  const sure = item.state !== "uncertain" || (await ask(tr("取回这条消息？", "Take this message back?"), tr("它可能已经送到了。取回来再发一次，VicBot 就会收到两条。直接点“重试”不会重复。", "It may have arrived. Sending it again after this would deliver it twice. Retry never does."), tr("仍然取回", "Take it back")));
  if (!sure || !(await discard(item))) return;
  const row = quote && data.rows.get(quote.rowId);
  composer.put({ text, quote: quote ? { ...quote, author: row?.author ?? "host", taskId: row?.taskId ?? null } : null, files: await freeFiles(attachments ?? []).catch(() => []) });
}

function savedFailure(reason?: string | null): string {
  switch (reason) {
    case 'timeout': return tr('消息已保存。处理超时，请重试。', 'Message saved. Processing timed out. Please retry.');
    case 'invalid-output': return tr('消息已保存。模型返回的内容未通过校验，请重试。', 'Message saved. The model response failed validation. Please retry.');
    case 'authorization': return tr('消息已保存。请检查访问权限后重试。', 'Message saved. Check your access before retrying.');
    case 'unavailable': return tr('消息已保存。暂时无法处理，请稍后重试。', 'Message saved. Processing is unavailable. Please retry later.');
    case 'revalidate': return tr('消息已保存。请检查会话和附件是否仍可用。', 'Message saved. Check that the conversation and attachments are still available.');
    default: return tr('消息已保存，处理未完成。可以重试或取消。','Message saved. Processing stopped. Retry or cancel.');
  }
}

export function waitingNode(item: OutboxItem, composer: Composer | null, onOpen?: (conversationId: string) => void): HTMLElement {
  const active = sending(item);
  const state = active ? "sending" : item.state;
  const saved = item.receipt;
  const status = saved ? (saved.state==='failed'
    ? savedFailure(saved.reason)
    : tr('消息已保存，等待处理结果。','Message saved. Waiting for the result.'))
    : state === "pending" && item.error === "intake_timeout"
    ? tr("处理超时，消息尚未写入对话。点“重试”可重新提交。", "Processing timed out before your message was saved to the conversation. Select Retry to send it again.")
    : state === "pending" && item.error === "intake_unavailable"
      ? tr("暂时无法处理，消息尚未写入对话。请稍后重试。", "Your message couldn’t be processed and hasn’t been saved to the conversation. Please retry later.")
      : WAIT[state]();
  const foot = h("div", `delivery ${state}`, h("span", "", status));
  if (saved) {
    foot.append(h('div','tools',saved.state==='failed' && button('small',tr('重试','Retry'),()=>void retry(item.id,onOpen)),
      button('small',tr('取消处理','Cancel processing'),()=>void cancelSaved(item.id))));
  } else if (!active && state !== "sending")
    foot.append(
      h(
        "div",
        "tools",
        (state === "pending" || state === "uncertain") && button("small", tr("重试", "Retry"), () => void retry(item.id, onOpen), "retry"),
        composer && action("small", tr("取回修改", "Take back"), () => takeBack(item, composer)),
      ),
    );
  if (state === "rejected" && item.error) foot.append(h("p", "", item.error === "reading is no longer available in this conversation"
    ? tr("在当前对话中找不到可访问的阅读资料。请取回消息，补充文章标题或链接后再发。", "I couldn’t access the reading in this conversation. Choose Take back and include the article title or link.") : readable(item.error)));
  const files = item.attachmentNames.map((name) => h("span", "file", name));
  return h("li", "msg me waiting", h("header", "who", h("span", "", tr("你", "You")), when(item.createdAt)), h("div", "bubble", h("div", "said", linkifyText(item.payload.text)), files.length > 0 && h("div", "files", ...files)), foot);
}

export function mountThread(host: HTMLElement, id: string, composer: Composer | null): View {
  const older = button("small", tr("更早的消息", "Earlier messages"), () => {
    const from = host.scrollHeight - host.scrollTop;
    older.disabled = true;
    void loadHistory(id)
      .catch((err) => toast(errorText(err)))
      .finally(() => {
        older.disabled = false;
        // Reading position stays put while history grows above it.
        requestAnimationFrame(() => (host.scrollTop = host.scrollHeight - from));
      });
  });
  const list = h("ol", "thread");
  const newest = button("small", "", () => host.scrollTo({ top: host.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" }), "down");
  host.classList.add("thread-scroll");
  host.append(older, list, h("div", "thread-end", newest));
  data.open = id;
  // A background tab, a scrollback page and a search jump must not clear
  // replies outside the viewport. The server acknowledges exact row ids.
  let active = true, sendingReads = false, retryCount = 0;
  const visible = new Set<HTMLElement>(), acknowledged = new Set<number>();
  let device = data.meta?.you.device;
  let retryReads: ReturnType<typeof setTimeout> | undefined;
  const flushReads = async () => {
    if (!active || sendingReads || retryReads || document.hidden || data.open !== id || !tracksReads(id) || !data.online || data.signedOut) return;
    if (device !== data.meta?.you.device) {
      device = data.meta?.you.device;
      acknowledged.clear();
    }
    const current = device;
    const bounds = host.getBoundingClientRect();
    const rows = [...visible].filter(el => {
      if (!list.contains(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.height > 0 && rect.width > 0 && rect.bottom > Math.max(0,bounds.top) && rect.top < Math.min(innerHeight,bounds.bottom);
    }).map(el => Number(el.dataset.row)).filter(row => !acknowledged.has(row)).slice(0,100);
    if (!rows.length) return;
    sendingReads = true;
    const ok = await acknowledgeVisible(id, rows).catch(() => false);
    sendingReads = false;
    if (!active) return;
    if (ok && current === data.meta?.you.device) {
      retryCount = 0;
      for (const row of rows) acknowledged.add(row);
      void flushReads();
    } else if (retryCount++ < 2) {
      retryReads = setTimeout(() => { retryReads = undefined; void flushReads(); }, 5000);
    }
  };
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const entry of entries) {
      const el = entry.target as HTMLElement;
      if (entry.isIntersecting && entry.intersectionRect.height > 0) visible.add(el);
      else visible.delete(el);
    }
    void flushReads();
  },{root:host,threshold:[0,0.01]});
  const resumeReads = () => { if (!document.hidden) void flushReads(); };
  document.addEventListener('visibilitychange', resumeReads);

  const below = () => host.scrollHeight - host.scrollTop - host.clientHeight;
  let news = false;
  const drawNewest = () => {
    const away = below();
    if (away < 120) news = false;
    newest.hidden = away < 300 && !news;
    newest.querySelector("span")!.textContent = news ? tr("有新消息", "New messages") : tr("回到最新", "Newest");
  };
  host.onscroll = drawNewest;

  let memoryKey = '';
  let memory: ReturnType<typeof memoryLinks> = {links:{},offer:null};
  const lookup = (rows:ThreadRow[], idle:boolean) => {
    const key = `${device}/${rows[0]?.id}/${rows.at(-1)?.id}/${rows.length}/${idle}/${data.online}`;
    if(key===memoryKey) return;
    memoryKey=key;
    memory={links:{},offer:null};
    if(!id || !rows.length || !idle || !data.online || data.meta?.you.scope==='notify') return;
    const params=new URLSearchParams({id});
    if(data.conversations.get(id)?.kind==='standalone' && rows.filter(r=>r.author==='person').length<=3) params.set('opening','1');
    const answers=rows.filter(r=>r.author==='host' && r.kind!=='status' && (r.traceId || /回到原对话|原对话(?:中)?(?:修改|更新|编辑)|return to the original conversation|open the original conversation|其他对话的记忆在这里只能查看|read-only here|只读/iu.test(r.text)));
    if(!answers.length && !params.has('opening')) return;
    for(let i=0;i<Math.max(1,answers.length);i+=100){
      const query=new URLSearchParams(params);
      if(i) query.delete('opening');
      for(const row of answers.slice(i,i+100)) query.append('answer',String(row.id));
      void api<typeof memory>(`/v1/conversations/memory?${query}`).then(result=>{
        if(!active || memoryKey!==key) return;
        Object.assign(memory.links,result.links);
        if(!i) memory.offer=result.offer;
        draw();
      }).catch(()=>{if(memoryKey===key) memoryKey='';});
    }
  };
  let shown = 0;
  const draw = () => {
    const near = below() < 120;
    const rows = rowsOf(id).filter((row) => !(row.kind === "status" && STARTED.test(row.text)));
    const queue = waiting(id);
    const c = data.conversations.get(id);
    const task = c && taskOf(c);
    const hasActiveOutbox = queue.some(pendingActive);
    const taskBusy = !!c && busy(c);
    const waitingForReply = awaitingReply(id, rows, task, taskBusy);
    const thinking = hasActiveOutbox || taskBusy || waitingForReply;
    lookup(rows,!thinking && !queue.length);
    const entries: Entry[] = [];
    let last = 0;
    for (const row of rows) {
      if (row.ts - last > GAP) entries.push({ key: `t${row.id}`, sig: "", make: () => h("li", "pause", when(row.ts)) });
      last = row.ts;
      entries.push({
        key: String(row.id),
        sig: sigOf(row)+JSON.stringify(memory.links[row.id] ?? []),
        make() {
          const node = rowNode(row, composer);
          const isReadOnlyEditRefusal=/回到原对话|原对话(?:中)?(?:修改|更新|编辑)|return to the original conversation|open the original conversation|其他对话的记忆在这里只能查看|read-only here|只读/iu.test(row.text);
          for(const source of memory.links[row.id] ?? []) {
            node.append(button(
              isReadOnlyEditRefusal ? 'primary memory-origin' : 'small memory-origin',
              (isReadOnlyEditRefusal ? tr('回到原对话修改 · ','Open original chat to edit · ') : tr('查看原文 · ','View source · '))+source.title,
              ()=>void openAt(source.id,source.row).catch(err=>toast(errorText(err))),
            ));
          }
          node.dataset.row = String(row.id);
          if (row.author === 'host' && row.kind !== 'status') observer?.observe(node);
          return node;
        },
      });
    }
    const offer=memory.offer;
    const linked = offer && Object.values(memory.links).some(links=>links.some(link=>link.row===offer.row));
    if(offer) entries.push({key:'continue',sig:JSON.stringify([offer,linked]),make(){
      const resume=button('primary',tr('带着这段对话接续','Continue with this chat'),async()=>{
        resume.disabled=true;
        try {
          const dest=await api<{id:string}>('/v1/conversations/memory',{body:{id,target:offer.id,through:offer.through}});
          if(active) await openAt(dest.id);
        } catch(err){ toast(errorText(err)); memoryKey=''; if(active) draw(); }
        finally {resume.disabled=false;}
      });
      return h('li','memory-offer',h('span','',tr('接续到 · ','Continue in · ')+offer.title),!linked && button('small',tr('查看原文','View source'),()=>void openAt(offer.id,offer.row).catch(err=>toast(errorText(err)))),resume);
    }});
    for (const item of queue) {
      // The stream can deliver the stored message before the reply that removes the waiting copy.
      const landed = rows.some((row) => row.author === "person" && row.ts >= item.createdAt - 2000 && row.text === item.payload.text);
      if (!landed) entries.push({ key: item.id, sig: item.receipt ? `receipt:${item.receipt.state}` : `${item.state}${sending(item)}`, make: () => waitingNode(item, composer) });
    }

    if (c && task?.status === "waiting_child" && !task.parentId && !thinking && task.statusReason?.includes("blocked")) {
      const children = [...data.tasks.values()].filter(part => part.parentId === task.id && part.status === "blocked");
      const budget = children.some(part => part.statusReason?.startsWith("budget:"));
      const writes = children.some(part => part.statusReason?.includes("no authorisation to write"));
      const message = writes ? tr("已完成的分析仍然保留。其余步骤需要保存文件，但这个任务只能读取资料。", "Your completed analysis is still here. The remaining steps tried to save files in a read-only task.") : budget && task.meta.research === "1"
        ? tr("检索已暂停，尚未得到核实过的资料。请在待处理中查看限制。增加预算无法提供缺少的联网搜索能力。", "Research paused before I could verify the sources. Check the limits in Waiting. Increasing the budget won’t add web search access.")
        : readable(task.statusReason);
      entries.push({ key: "paused", sig: message, make: () => {
        const link = h("a", "btn", tr("查看待处理事项", "Open Waiting"));
        link.href = href("inbox");
        const original = rows.find(row => row.author === "person" && row.taskId === task.id);
        const draft = original && !original.attachments?.length && !original.quote && task.trust === "read" && data.meta?.you.scope !== "notify" && (writes || budget)
          ? button("small", tr("用原问题起草新对话", "Draft a new talk with this question"), () => draftNewTalk(original.text)) : null;
        return h("li", "msg note", h("p", "", message), draft, link);
      } });
    }
    const liveStream = data.streams.get(id);
    if (liveStream && liveStream.text.trim()) {
      const stoppable = task && taskBusy && worldOf(c!, task) === "talk" && data.meta?.you.scope !== "notify";
      entries.push({
        key: "streaming",
        sig: `${liveStream.runId}:${liveStream.text.length}:${stoppable}`,
        make: () => {
          const body = h("div", "answer stream-body", markdown(liveStream.text, toTask), h("span", "stream-caret"));
          const head = h("header", "who", h("span", "", "VicBot"));
          const stopBtn = stoppable ? h("div", "stream-actions", button("small", tr("停下", "Stop"), () => void act({ type: "cancel", taskId: task.id }).catch((err) => toast(errorText(err))))) : null;
          const node = h("li", "msg vic streaming", head, body, stopBtn);
          node.setAttribute("aria-live", "polite");
          return node;
        },
      });
    }
    if (thinking && !(liveStream && liveStream.text.trim())) {
      const parts = task ? workState(task, data.tasks.values()).activeParts : [];
      // What a part is doing now is newer than anything its Task said before handing the work out.
      const doing = parts.find((part) => part.status !== "queued");
      const own = data.steps.get((doing ?? task)?.id ?? "");
      const hasSavedReceipt = queue.some((item) => !!item.receipt && item.receipt.state !== "failed");
      const step = taskBusy
        ? (doing ? (own ? `${partKey(doing.planKey ?? "")} ${own}`.trim() : tr(`正在做：${partTitle(doing)}`, `Working on: ${partTitle(doing)}`)) : (own ?? (!task || worldOf(c!, task) === "talk" ? tr("正在想", "Thinking") : tr("正在进行", "Working"))))
        : hasActiveOutbox
          ? (hasSavedReceipt ? tr("已保存，正在理解…", "Saved, understanding…") : tr("正在送出…", "Sending…"))
          : tr("正在准备回复…", "Preparing reply…");
      // Stopping a Task ends every part, so only its title block offers that, behind a second press.
      const stoppable = task && taskBusy && worldOf(c!, task) === "talk" && data.meta?.you.scope !== "notify";
      entries.push({
        key: "live",
        sig: `${step}${stoppable}`,
        make: () => {
          const node = h("li", "live", h("i", "ember"), h("span", "", step), stoppable && button("small", tr("停下", "Stop"), () => void act({ type: "cancel", taskId: task.id }).catch((err) => toast(errorText(err)))));
          node.setAttribute("role", "status");
          node.setAttribute("aria-live", "polite");
          return node;
        },
      });
    }
    patch(list, entries);
    for (const el of visible) if (!list.contains(el)) {
      observer?.unobserve(el);
      visible.delete(el);
    }
    if (!tracksReads(id)) data.unread.delete(id);
    else void flushReads();
    const history = historyOf(id);
    older.hidden = !history?.hasOlder;
    // Follow new words only for someone already reading the end, or who just spoke.
    const spoke = queue.length > 0 && entries.length > shown;
    if (!shown || near || spoke) {
      host.scrollTop = host.scrollHeight;
      if (!shown && entries.length) restoreScroll(host);
    } else if (entries.length > shown) news = true;
    shown = entries.length;

    const wanted = wantedIn(id);
    const found = wanted !== null && list.querySelector<HTMLElement>(`[data-row="${wanted}"]`);
    if (found) {
      found.scrollIntoView({ block: "center" });
      found.classList.add("found");
      setTimeout(() => found.classList.remove("found"), 2400);
    }
    drawNewest();
  };
  const load = () => void loadHistory(id).catch((err) => toast(errorText(err)));
  const stop = subscribe(draw);
  const stopReload = onMessage((message) => message === null && load());
  if (!historyOf(id)) load();
  draw();
  return {
    destroy() {
      active = false;
      observer?.disconnect();
      clearTimeout(retryReads);
      document.removeEventListener('visibilitychange', resumeReads);
      stop();
      stopReload();
      host.onscroll = null;
      if (data.open === id) data.open = null;
    },
  };
}
