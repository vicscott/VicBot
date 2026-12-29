/**
 * Bounded by design, and counted the way the protocol counts.
 *
 * Bodies are measured in UTF-8 bytes, not characters. A limit that refuses a message is a refusal the
 * sender can fix; a limit that truncates the question, the acceptance condition or a citation is a
 * message that lies about what it asked.
 */
export const COMM_LIMITS = {
  noticeBytes: 4 * 1024,
  askBytes: 8 * 1024,
  answerBytes: 16 * 1024,
  /** One root task's whole correspondence, unless it is an answer: answering must stay possible. */
  messagesPerRoot: 200,
  openAsksPerRoot: 10,
  maxWaitDepth: 3,
  maxRounds: 3,
  maxRecipients: 8,
  maxRefs: 24,
  /** The Ask deadline is absolute and bounded on both sides. */
  minDeadlineMs: 1_000,
  maxDeadlineMs: 7 * 24 * 60 * 60_000,
  /** How many messages one prompt section may carry; the rest waits for the next turn. */
  inboxMessages: 8,
  inboxChars: 6_000,
  /** Answers to a member's own asks are carried again after a restart so a resume never loses them. */
  recentAnswers: 3,
  answerWindowMs: 24 * 60 * 60_000,
} as const;

export const BODY_FIELDS = {
  'notice.v1': ['schema', 'to', 'category', 'priority', 'subject', 'content', 'impact', 'requiresReply', 'refs', 'dedupeKey'],
  'ask.v1': ['schema', 'to', 'question', 'context', 'blocking', 'expectedAnswer', 'deadline', 'replyTo', 'refs', 'dedupeKey'],
  'answer.v1': ['schema', 'replyTo', 'status', 'answer', 'basis', 'limitations', 'refs', 'dedupeKey'],
} as const;

export type BodySchema = keyof typeof BODY_FIELDS;
