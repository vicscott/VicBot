import type { FeedbackResult } from "../../../src/feedback";
import { api } from "../../core/connection";
import { h, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { form, group } from "../../core/kit";

export const feedback: Section = {
  id: "feedback",
  group: "host",
  title: () => tr("反馈", "Feedback"),
  mount(host) {
    const outcome = h("p", "hint");
    outcome.role = "status";
    const node = form(
      [
        { name: "text", label: tr("哪里可以更好？", "What should be better?"), rows: 6, maxLength: 5000 },
        { name: "contact", label: tr("你的邮箱", "Your email"), hint: tr("想收到回复时再填。", "Only if you would like a reply."), type: "email", optional: true, maxLength: 200, autocomplete: "email" },
      ],
      tr("发送", "Send"),
      async ({ text, contact }) => {
        outcome.textContent = "";
        const { delivered, mailto, error } = await api<FeedbackResult>("/v1/feedback", { body: { text, contact: contact || undefined } });
        if (delivered) {
          node.querySelector("textarea")!.value = "";
          outcome.textContent = tr("已发送，谢谢！", "Sent. Thank you!");
        } else if (mailto?.startsWith("mailto:")) {
          outcome.replaceChildren(tr("已经存在主机上，但主机没能把它发出去。", "It is saved on the host, but the host could not send it. "), Object.assign(h("a", "", tr("用你的邮件应用发送", "Send it from your mail app")), { href: mailto }));
        } else outcome.textContent = error ?? tr("已经存在主机上，稍后会发送。", "It is saved on the host and will be sent later.");
      },
    );
    node.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      node.requestSubmit();
    });
    host.append(group("", tr("想法、问题，什么都可以说。它会发到 VicBot 维护者的邮箱，只包含你在这里写的内容、VicBot 版本和主机的系统。", "Ideas, bugs, anything. It goes to the VicBot maintainer's mailbox with only what you write here, the VicBot version and the host's system."), node, outcome));
    return { destroy() {} };
  },
};
