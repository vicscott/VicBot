import "./plugins.css";
import type { TelegramView } from "../../../src/telegram-plugin";
import type { TelegramComparison, TelegramPostCategory, TelegramPricePoint, TelegramSourceView } from "../../../src/telegram-source";
import type { SourceWatchAlert, SourceWatchView } from "../../../src/telegram-source-watch";
import { api } from "../../core/connection";
import { h, patch, swap, tr, when } from "../../core/dom";
import { action, confirmed, form, group, line, lines, loaded, outside, type Loaded } from "../../core/kit";
import { deliveryOf } from "./rules";
import { warning } from "./shared";

export const BOT = "/v1/market/telegram";
const SOURCES = `${BOT}/sources`;
const WATCHES = `${BOT}/source-watches`;

const CATEGORY: Record<TelegramPostCategory, () => string> = {
  stock: () => tr("库存声明", "Stock claim"),
  promotion: () => tr("促销/上新", "Promotion"),
  announcement: () => tr("公告", "Announcement"),
};
const ALERT: Record<SourceWatchAlert["status"], () => string> = {
  pending: () => tr("等待发送", "waiting to be sent"),
  sent: () => tr("已发送", "sent"),
  failed: () => tr("发送失败", "could not be sent"),
  noted: () => tr("只记录在这里", "recorded here only"),
};

const nameOf = ({ title, handle }: TelegramSourceView): string => title || `@${handle}`;
const money = ({ currency, price }: Pick<TelegramPricePoint, "currency" | "price">): string => `${currency} ${price.toFixed(2)}`;
const at = (ts: number | null): string => (ts ? when(ts) : tr("时间未知", "time unknown"));
const pad = (n: number): string => String(n).padStart(2, "0");
/** What the host accepts as a drop. */
const percent = (input: HTMLInputElement): HTMLInputElement => Object.assign(input, { type: "number", min: "1", max: "90", step: "0.5" });

/**
 * What is read from Telegram, and the monitors on it. Removing a source takes its monitors along, so one
 * answer draws both, although the person's own account stands between them on the page.
 */
export function feeds(above: HTMLElement, below: HTMLElement): Loaded {
  const sourceList = lines();
  const watchList = lines();
  const create = h("div");
  const add = form([{ name: "url", label: tr("公开频道的链接", "Link to a public channel"), type: "url", placeholder: "https://t.me/s/example_channel" }], tr("添加", "Add"), async ({ url }) => {
    // The channel is kept even when its first read fails, and then its line says why.
    await api(SOURCES, { body: { type: "add", url } });
    add.reset();
    await view.reload();
  });
  const view = loaded(
    above,
    async () => {
      const [{ sources, botQuery }, { watches }] = await Promise.all([api<{ sources: TelegramSourceView[]; botQuery: { enabled: boolean; targets: string[] } }>(SOURCES), api<{ watches: SourceWatchView[] }>(WATCHES)]);
      return { sources, botQuery, watches };
    },
    ({ sources, botQuery, watches }) => {
      patch(sourceList, sources.map((source) => ({ key: source.id, sig: JSON.stringify(source), make: () => sourceLine(source, view.reload) })));
      patch(watchList, watches.map((watch) => ({ key: String(watch.id), sig: JSON.stringify(watch), make: () => watchLine(watch, view.reload) })));
      patch(create, [
        sources.length
          ? { key: "new", sig: JSON.stringify(sources.map((source) => [source.id, nameOf(source)])), make: () => newWatch(sources, view.reload) }
          : { key: "none", sig: "", make: () => h("p", "hint", tr("先添加一个公开频道，或从自己的账号里选一个来源。", "Add a public channel first, or select a source from your own account.")) },
      ]);
      swap(
        below,
        group(
          tr("监控与降价提醒", "Monitors and price alerts"),
          tr("到时间就直接读取信息源并记下价格，不靠模型猜。降价达到你设的比例才提醒，同一个价格不会重复提醒。来自你自己账号的只记录在这里，不会发到机器人聊天。", "On schedule it reads the source and records the prices, without a model guessing. It alerts only when a price drops by the share you set, and never twice for one price. What comes from your own account is recorded here only and never sent to a bot chat."),
          create,
          watches.length ? watchList : h("p", "hint", tr("还没有监控。", "No monitors yet.")),
        ),
      );
      return group(
        tr("信息源", "Sources"),
        tr("粘贴公开频道的链接，读取它公开预览页上的帖子、商品、价格和时间。不需要机器人令牌，也不会用到你的账号。", "Paste a public channel's link to read the posts, items, prices and times on its public preview page. It needs no bot token and does not use your account."),
        add,
        sources.length ? sourceList : h("p", "hint", tr("还没有信息源。", "No sources yet.")),
        h("p", "hint", tr("频道帖子只是公告，不是实时库存；购买前请向卖家确认。价格和时间都来自帖子原文。", "A channel post is an announcement, not live stock; ask the seller before you buy. Prices and times come from the post itself.")),
        h(
          "p",
          "hint",
          botQuery.enabled
            ? tr(`可以询问的机器人只有：${botQuery.targets.map((name) => `@${name}`).join("、")}。在私聊里用 /askbot，回复只当资料看，不能执行操作。`, `Only these bots can be asked: ${botQuery.targets.map((name) => `@${name}`).join(", ")}. Use /askbot in a private chat; a reply is treated as data and cannot act.`)
            : tr("还不能询问其他机器人。需要双方都开启 bot-to-bot communication，并在 VICBOT_TELEGRAM_BOT_TARGETS 里写明目标。", "Other bots cannot be asked yet. Both bots must turn on bot-to-bot communication, and VICBOT_TELEGRAM_BOT_TARGETS has to name them."),
        ),
      );
    },
  );
  return view;
}

function sourceLine(source: TelegramSourceView, reload: () => Promise<void>): HTMLElement {
  const own = source.kind === "user-read";
  const node = line(
    outside(source.url, nameOf(source)),
    [own ? tr("自己的账号", "Own account") : tr("公开频道", "Public channel"), source.handle, tr(`${source.postCount} 条帖子`, `${source.postCount} posts`), source.lastCheckedAt ? tr(`上次读取 ${when(source.lastCheckedAt)}`, `Last read ${when(source.lastCheckedAt)}`) : tr("还没读取过", "Never read")].join(" · "),
    action("small", tr("刷新", "Refresh"), async () => {
      try {
        await api(own ? `${BOT}/user` : SOURCES, { body: { type: own ? "read" : "refresh", id: source.id } });
      } finally {
        // The host writes a failed read down as well.
        await reload();
      }
    }, "retry"),
    confirmed("small danger", tr("移除", "Remove"), tr("连同价格历史一起删除，再点一次", "Deletes its prices too. Press again"), async () => {
      await api(SOURCES, { body: { type: "remove", id: source.id } });
      await reload();
    }),
  );
  const priced = source.items.flatMap(({ latest, ...item }) => (latest ? [{ ...item, latest }] : [])).slice(0, 3);
  node.append(
    h(
      "div",
      "plug-more",
      !!source.lastError && h("p", "plug-warn", tr(`上次读取失败：${source.lastError}`, `The last read failed: ${source.lastError}`)),
      ...priced.map(({ label, latest, productRef, productUrl, history }) =>
        h(
          "p",
          "",
          h("strong", "", label),
          ` ${money(latest)}`,
          h(
            "span",
            "plug-facts",
            outside(latest.postUrl, tr(`帖子 ${latest.postId}`, `Post ${latest.postId}`)),
            ` · ${at(latest.publishedAt)}`,
            !!productRef && " · ",
            !!productRef && outside(productUrl, tr(`商品 ${productRef}`, `Item ${productRef}`)),
            // Newest first in the answer, but a price is read from old to new.
            history.length > 1 && ` · ${history.slice(0, 5).reverse().map(money).join(" → ")}`,
          ),
        ),
      ),
      ...source.posts.slice(0, 2).map((post) => h("p", "", h("span", post.category === "stock" ? "status warn" : "status", CATEGORY[post.category]?.() ?? post.category), " ", outside(post.url, at(post.publishedAt)), ` — ${[...post.text.replace(/\s+/g, " ")].slice(0, 140).join("")}`)),
    ),
  );
  return node;
}

function newWatch(sources: TelegramSourceView[], reload: () => Promise<void>): HTMLElement {
  const node = form(
    [
      { name: "sourceId", label: tr("信息源", "Source"), options: sources.map((source) => [source.id, nameOf(source)]) },
      // The host takes Monday when no day is named.
      { name: "cadence", label: tr("多久一次", "How often"), options: [["daily", tr("每天", "Every day")], ["weekly", tr("每周一", "Every Monday")]] },
      { name: "at", label: tr("时间", "Time"), type: "time", value: "09:00", hint: tr("按主机的时间", "By the host's clock") },
      { name: "dropPercent", label: tr("降价多少才提醒（%）", "Alert from a drop of (%)"), type: "number", value: "5" },
    ],
    tr("创建监控", "Create monitor"),
    async ({ sourceId, cadence, at: time, dropPercent }) => {
      const { kind } = sources.find((source) => source.id === sourceId)!;
      // Asked now, since a chat may have been connected or removed after this page was drawn.
      const delivery = deliveryOf(kind, await api<TelegramView>(BOT));
      await api(WATCHES, { body: { type: "create", sourceId, cadence, at: time, dropPercent: Number(dropPercent), delivery } });
      await reload();
    },
  );
  percent(node.elements.namedItem("dropPercent") as HTMLInputElement);
  return node;
}

function watchLine(watch: SourceWatchView, reload: () => Promise<void>): HTMLElement {
  const run = async (type: string, more: object = {}) => {
    await api(WATCHES, { body: { type, id: watch.id, ...more } });
    await reload();
  };
  const paused = watch.status === "paused";
  const drop = percent(h("input", "field plug-percent"));
  drop.value = String(watch.dropPercent);
  drop.ariaLabel = tr("降价多少才提醒（%）", "Alert from a drop of (%)");
  const day = watch.weekday ?? 1;
  const often = watch.cadence === "weekly" ? tr(`每周${"日一二三四五六"[day]}`, `Every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day]}`) : tr("每天", "Every day");
  const node = line(
    h("span", "plug-name", `${watch.source ? nameOf(watch.source) : watch.sourceId} #${watch.id}`, h("span", paused ? "status" : "status ok", paused ? tr("已暂停", "Paused") : tr("运行中", "Running"))),
    [`${often} ${pad(Math.floor(watch.atMinute / 60))}:${pad(watch.atMinute % 60)}`, tr(`降价 ${watch.dropPercent}% 起提醒`, `Alerts from a drop of ${watch.dropPercent}%`), watch.delivery === "telegram" ? tr("发到 Telegram 私聊", "Sent to your Telegram chat") : tr("只记录在这里", "Recorded here only")].join(" · "),
    drop,
    action("small", tr("保存比例", "Save"), async () => {
      if (drop.reportValidity()) await run("threshold", { percent: Number(drop.value) });
    }),
    paused ? action("small", tr("恢复", "Resume"), () => run("resume"), "play") : action("small", tr("暂停", "Pause"), () => run("pause"), "pause"),
    confirmed("small danger", tr("移除", "Remove"), tr("连同提醒记录一起删除，再点一次", "Deletes its alerts too. Press again"), () => run("remove")),
  );
  node.append(
    h(
      "div",
      "plug-more",
      !!watch.lastNote && h("p", "", watch.lastNote),
      !!watch.lastError && h("p", "plug-warn", watch.lastError),
      ...watch.alerts.slice(0, 2).map((alert) => h("p", "", outside(alert.postUrl, alert.label), `: ${money({ ...alert, price: alert.oldPrice })} → ${money({ ...alert, price: alert.newPrice })} (−${Number(alert.dropPercent.toFixed(1))}%) · ${ALERT[alert.status]?.() ?? alert.status}`)),
    ),
  );
  return node;
}

export function compare(): HTMLElement {
  const result = h("div", "plug-stack");
  return group(
    tr("多来源比价", "Compare sources"),
    tr("只比较商品名和币种都相同的。商品编号由各商家自己定，编号相同也不代表是同一个商品，所以只展示、不合并。", "Compares only items with the same name and currency. Each seller makes up its own item codes, so equal codes prove nothing: they are shown, never merged."),
    form([{ name: "query", label: tr("商品名", "Item name"), placeholder: tr("例如 Gemini Plus", "For example Gemini Plus"), optional: true, hint: tr("留空就比较全部。", "Leave it empty to compare everything.") }], tr("比价", "Compare"), async ({ query }) => {
      result.replaceChildren();
      const { groups, mixedCurrencyKeys } = await api<TelegramComparison>(WATCHES, { body: { type: "compare", query } });
      swap(
        result,
        !groups.length && h("p", "hint", tr("没有在多个来源里都出现的商品。", "No item appears in more than one source.")),
        ...groups.map(({ label, currency, offers, productRefsDiffer }) =>
          h(
            "div",
            "plug-stack",
            h("strong", "", `${label} (${currency})`),
            lines(...offers.map((offer) => line(outside(offer.postUrl, offer.sourceTitle), [money(offer), offer.productRef].filter(Boolean).join(" · ")))),
            productRefsDiffer && warning(tr("各商家的商品编号不同。编号只供参考，不能证明是同一个商品。", "The sellers use different item codes. They are shown for reference and do not prove it is the same item.")),
          ),
        ),
        mixedCurrencyKeys.length > 0 && warning(tr(`这些商品有不止一种币种，没有换算，也没有合并：${mixedCurrencyKeys.join("、")}`, `These items appear in more than one currency and were neither converted nor merged: ${mixedCurrencyKeys.join(", ")}`)),
      );
    }),
    result,
  );
}
