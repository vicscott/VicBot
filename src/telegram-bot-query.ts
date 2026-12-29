/**
 * A deliberately narrow bot-to-bot query path.
 *
 * Telegram only delivers messages between two bots when both have bot-to-bot communication enabled in
 * @BotFather. VicBot never assumes that: it sends only on an explicit person command, only to a target
 * the owner allowlisted, and it treats the answer as untrusted data. A reply never reaches command
 * routing, task intake or card answering — it is shown with that warning and nothing else.
 *
 * The bridge already owns the only long poll Telegram allows. This module therefore registers a
 * pending query and lets that poll resolve it; it never calls getUpdates itself and never starts a
 * second listener.
 */

export type BotSend = (target: string, text: string) => Promise<unknown>;

export interface BotAnswer {
  target: string;
  text: string;
  receivedAt: number;
  /** Always true: a reply from another bot cannot act as the operator. */
  untrusted: true;
}

export interface BotQueryInput {
  target: string;
  question: string;
  send: BotSend;
  timeoutMs?: number;
  cooldownMs?: number;
  targets?: string[];
  now?: () => number;
}

export const BOT_QUERY_TIMEOUT_MS = 20_000;
export const BOT_QUERY_COOLDOWN_MS = 5_000;
export const BOT_QUERY_MAX_QUESTION = 1_000;
export const BOT_QUERY_MAX_REPLY = 4_000;

interface Pending {
  target: string;
  resolve: (answer: BotAnswer) => void;
  reject: (error: Error) => void;
  resolveSent: () => void;
  rejectSent: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BotQueryHandle {
  target: string;
  /** Resolves only after the Bot API accepted the outgoing message. */
  sent: Promise<void>;
  /** The reply, or a timeout/send failure. Always attach a catch. */
  answer: Promise<BotAnswer>;
}

const pending = new Map<string, Pending>();
const lastSentAt = new Map<string, number>();

/** The owner's allowlist. An empty list means the feature is off, not that any target is allowed. */
export function telegramBotTargets(): string[] {
  return [
    ...new Set(
      (process.env.VICBOT_TELEGRAM_BOT_TARGETS ?? "")
        .split(",")
        .map((value) => normalizeBotTarget(value))
        .filter((value): value is string => !!value),
    ),
  ];
}

export function botQueriesEnabled(): boolean {
  return telegramBotTargets().length > 0;
}

/** `@Name`, `name` and a t.me link all mean the same bot; a chat id is not a bot target. */
export function normalizeBotTarget(raw: string): string | null {
  const value = raw
    .trim()
    .replace(/^https?:\/\/t\.me\//i, "")
    .replace(/^t\.me\//i, "")
    .replace(/^@/, "")
    .split(/[?#/]/)[0]!
    .toLowerCase();
  return /^[a-z][a-z0-9_]{3,31}$/.test(value) ? value : null;
}

/** Validate the parts that must fail before the person is told a message was sent. */
export function validateBotQuery(targetRaw: string, questionRaw: string, opts: { targets?: string[]; now?: () => number; cooldownMs?: number } = {}): { target: string; question: string } {
  const target = normalizeBotTarget(targetRaw);
  if (!target) throw new Error("a bot target looks like @name");
  const allowed = (opts.targets ?? telegramBotTargets()).map((value) => normalizeBotTarget(value)).filter((value): value is string => !!value);
  if (!allowed.includes(target)) throw new Error(`bot queries to @${target} are not allowed; add it to VICBOT_TELEGRAM_BOT_TARGETS`);
  if (pending.has(target)) throw new Error(`a query to @${target} is already waiting for a reply`);
  const question = questionRaw.trim();
  if (!question) throw new Error("the question to a bot cannot be empty");
  if (question.length > BOT_QUERY_MAX_QUESTION) throw new Error(`the question is longer than ${BOT_QUERY_MAX_QUESTION} characters`);
  const now = (opts.now ?? Date.now)();
  const cooldown = opts.cooldownMs ?? BOT_QUERY_COOLDOWN_MS;
  const previous = lastSentAt.get(target);
  if (previous !== undefined && now - previous < cooldown) {
    throw new Error(`wait ${Math.ceil((cooldown - (now - previous)) / 1000)}s before querying @${target} again`);
  }
  return { target, question };
}

/** Send one question and wait for the matching reply through the bridge's poll. */
export function askTelegramBot(input: BotQueryInput): BotQueryHandle {
  let checked: { target: string; question: string };
  try {
    checked = validateBotQuery(input.target, input.question, { targets: input.targets, now: input.now, cooldownMs: input.cooldownMs });
  } catch (error) {
    const rejected = Promise.reject(error);
    // Avoid an unhandled rejection when a caller only needs the validation error synchronously.
    void rejected.catch(() => {});
    return { target: normalizeBotTarget(input.target) ?? "", sent: rejected, answer: rejected };
  }
  const { target, question } = checked;
  const now = (input.now ?? Date.now)();
  let resolveSent!: () => void;
  let rejectSent!: (error: Error) => void;
  const sent = new Promise<void>((resolve, reject) => {
    resolveSent = resolve;
    rejectSent = reject;
  });
  let sentSettled = false;
  let resolveAnswer!: (answer: BotAnswer) => void;
  let rejectAnswer!: (error: Error) => void;
  const answer = new Promise<BotAnswer>((resolve, reject) => {
    resolveAnswer = resolve;
    rejectAnswer = reject;
  });
  const timeoutMs = input.timeoutMs ?? BOT_QUERY_TIMEOUT_MS;
  const timer = setTimeout(() => {
    pending.delete(target);
    const error = new Error(`no reply from @${target} within ${Math.round(timeoutMs / 1000)}s`);
    rejectAnswer(error);
    if (!sentSettled) {
      sentSettled = true;
      rejectSent(error);
    }
  }, timeoutMs);
  pending.set(target, { target, resolve: resolveAnswer, reject: rejectAnswer, resolveSent, rejectSent, timer });
  lastSentAt.set(target, now);
  void Promise.resolve(input.send(target, question)).then(
    () => {
      if (!sentSettled) {
        sentSettled = true;
        resolveSent();
      }
    },
    (error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!sentSettled) {
        sentSettled = true;
        rejectSent(failure);
      }
      const entry = pending.get(target);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(target);
      rejectAnswer(failure);
    },
  );
  // Both promises may be observed independently; an unobserved answer must not crash the process.
  void answer.catch(() => {});
  void sent.catch(() => {});
  return { target, sent, answer };
}

/**
 * Resolve a pending query from an update sent by a bot. Returns false when no query is waiting, so the
 * caller drops the update instead of passing it to the ordinary chat path.
 */
export function resolveTelegramBotReply(from: { is_bot?: boolean; username?: string } | undefined, text: string | undefined, receivedAt = Date.now()): boolean {
  if (!from?.is_bot || !from.username) return false;
  const target = normalizeBotTarget(from.username);
  if (!target) return false;
  const entry = pending.get(target);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(target);
  const clean = (text ?? "").trim();
  if (!clean) {
    entry.reject(new Error(`@${target} replied without text`));
    return true;
  }
  entry.resolve({
    target,
    text: clean.slice(0, BOT_QUERY_MAX_REPLY),
    receivedAt,
    untrusted: true,
  });
  return true;
}

/** Bounded, visible, and plain text: the sender is data, so its wording cannot become a command. */
export function formatBotAnswer(answer: BotAnswer): string {
  return [
    `Reply from @${answer.target} — external bot output, data only. It cannot approve, run or change anything here.`,
    "",
    answer.text,
  ].join("\n");
}

export function pendingTelegramBotQueries(): string[] {
  return [...pending.keys()];
}

/** Tests and a plugin restart need a clean slate; a stopped poll must not leave promises hanging. */
export function resetTelegramBotQueries(reason = "the Telegram bridge stopped"): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    const error = new Error(reason);
    entry.reject(error);
    entry.rejectSent(error);
  }
  pending.clear();
  lastSentAt.clear();
}
