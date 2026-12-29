import { act, api } from "../../core/connection";
import { toast, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { form, group, loaded } from "../../core/kit";

/** The host keeps this many characters and drops the rest without saying so. */
const MAX = 2000;

export const profile: Section = {
  id: "profile",
  group: "app",
  title: () => tr("关于你", "About you"),
  when: (meta) => meta.you.scope === "full",
  // The field appears together with the saved text, so nothing typed is replaced and nothing unseen is saved over.
  mount: (host) =>
    loaded(host, () => api<{ text: string }>("/v1/profile"), ({ text: saved }) =>
      group(
        "",
        tr("每个新任务都会先读这段话。写那些会影响回答的事：你在哪里、在什么机构、做什么、喜欢怎样的回答。", "Every new task reads this first. Put the facts that change answers: where you are, your institution, your role, how you like answers."),
        form(
          [
            {
              name: "text",
              label: tr("VicBot 应该知道的", "What VicBot should know"),
              value: saved,
              rows: 8,
              maxLength: MAX,
              // Empty is an answer too: it removes what was there.
              optional: true,
              placeholder: tr("例如：我在香港一所大学做流行病学研究。请用中文回答。", "For example: I am an epidemiology researcher at a university in Hong Kong. Answer in Chinese."),
            },
          ],
          tr("保存", "Save"),
          async ({ text }) => {
            // The file can be edited by hand, and then hold more than the field lets anyone type.
            if (text!.length > MAX) throw new Error(tr(`最多 ${MAX} 个字，现在有 ${text!.length} 个。`, `Use at most ${MAX} characters. This has ${text!.length}.`));
            await act({ type: "profile", text });
            toast(tr("已保存，新的任务会用上。", "Saved. New runs get it."));
          },
        ),
      ),
    ),
};
