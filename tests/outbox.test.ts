import { expect, test } from "bun:test";
import {
  OUTBOX_ITEM_BYTES,
  OUTBOX_LIMIT,
  OUTBOX_TEXT_CHARS,
  addOutbox,
  checkOutboxIdentity,
  createOutboxItem,
  failedAttemptOutcome,
  normalizeOutbox,
  OUTBOX_SENDING_STALE_MS,
  outboxProblem,
  outboxRetryAllowed,
  outboxStateLabel,
  readOutboxItem,
  clearDeliveryNotice,
  removeOutbox,
  retryable,
  updateOutboxItem,
  type OutboxItem,
  type OutboxPayload,
} from "../ui/outbox";

const payload = (text = "Summarize note.txt"): OutboxPayload => ({
  type: "say",
  text,
  context: "t_aaaaaaaaaa",
  quote: { rowId: 7, text: "the quoted part" },
  attachments: ["a_one"],
  route: "build",
  effort: "standard",
  cwd: "/tmp/work",
  browser: true,
  snapshot: true,
});

const item = (id = "id-1", overrides: Partial<OutboxItem> = {}): OutboxItem => ({
  ...createOutboxItem({ id, payload: payload(), target: "#t_aaaaaaaaaa · A task", device: "device-a", attachmentNames: ["note.txt"], now: 1_000 }),
  ...overrides,
});

const safe = (value: unknown) => {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
};

test("a queued message preserves the complete request and its original id", () => {
  const original = item();
  expect(original.payload).toEqual(payload());
  expect(original.device).toBe("device-a");
  expect(original.target).toContain("#t_aaaaaaaaaa");
  expect(original.attachmentNames).toEqual(["note.txt"]);
  expect(original.state).toBe("pending");
  expect(original.attempted).toBe(false);
  expect(original.revision).toBe(0);

  const sending = updateOutboxItem([original], original.id, { state: "sending", attempted: true }, 2_000)[0]!;
  const unknown = updateOutboxItem([sending], original.id, { state: "uncertain", error: "Delivery unknown" }, 3_000)[0]!;
  expect(sending.revision).toBe(1);
  expect(unknown.revision).toBe(2);
  expect(unknown.id).toBe(original.id);
  expect(unknown.payload).toEqual(original.payload);
  expect(unknown.device).toBe(original.device);
  expect(unknown.createdAt).toBe(original.createdAt);
  expect(unknown.attempted).toBe(true);
  expect(unknown.state).toBe("uncertain");
});

test("the queued request is a snapshot, not a live reference to the composer payload", () => {
  const live = payload();
  const queued = createOutboxItem({ id: "id-snapshot", payload: live, target: "Home", device: null });
  live.text = "changed after queueing";
  live.quote = { rowId: 99, text: "new quote" };
  expect(queued.payload.text).toBe("Summarize note.txt");
  expect(queued.payload.quote).toEqual({ rowId: 7, text: "the quoted part" });
});

test("a payload with an interrupt, an empty body or too much text is not queued", () => {
  expect(outboxProblem(payload(), { interrupt: true })).toContain("Interrupts");
  expect(outboxProblem({ type: "say", text: "   " })).toContain("empty");
  expect(outboxProblem({ type: "say", text: "x".repeat(OUTBOX_TEXT_CHARS + 1) })).toContain("longer");
  expect(outboxProblem({ type: "say", text: "ok", blob: "x".repeat(OUTBOX_ITEM_BYTES) })).toContain("too large");
  expect(outboxProblem(payload())).toBeNull();
});

test("stored rows are validated, deduplicated and recovered from a closed-page send", () => {
  const now = 5_000;
  const valid = safe(item("id-valid", { createdAt: now, updatedAt: now }));
  const sending = safe(item("id-sending", { createdAt: now + 1, updatedAt: now + 1, state: "sending", attempted: true }));
  const duplicate = safe(item("id-valid", { createdAt: now + 2, updatedAt: now + 2 }));
  const badVersion = { ...safe(item("id-bad-version", { createdAt: now + 3, updatedAt: now + 3 })) as object, version: 99 };
  const badPayload = { ...safe(item("id-bad-payload", { createdAt: now + 4, updatedAt: now + 4 })) as object, payload: { type: "say" } };
  const result = normalizeOutbox([valid, sending, duplicate, badVersion, badPayload, null, "nope"]);

  expect(result.items.map((x) => x.id)).toEqual(["id-valid", "id-sending"]);
  expect(result.dropped).toBe(5);
  expect(result.recovered).toEqual(["id-sending"]);
  const recovered = result.items[1]!;
  expect(recovered.state).toBe("uncertain");
  expect(recovered.attempted).toBe(true);
  expect(recovered.error).toContain("delivery is unknown");
  expect(recovered.updatedAt).toBeGreaterThan(now + 1);

  // Recovery is a state transition only; the request and idempotency id are untouched.
  expect(recovered.payload).toEqual(payload());
  expect(recovered.id).toBe("id-sending");
});

test("a live sending row is left alone unless recovery owns the send lock or it is stale", () => {
  const sending = item("id-live", { state: "sending", attempted: true, updatedAt: 5_000 });
  const live = normalizeOutbox([safe(sending)], { recoverSending: () => false });
  expect(live.items[0]?.state).toBe("sending");
  expect(live.recovered).toEqual([]);

  const stale = normalizeOutbox([safe(sending)], { recoverSending: (row) => outboxRetryAllowed(row, 5_000 + OUTBOX_SENDING_STALE_MS + 1) });
  expect(stale.items[0]?.state).toBe("uncertain");
  expect(stale.recovered).toEqual(["id-live"]);
});

test("a later failure never relabels an attempted message as not sent", () => {
  const pending = failedAttemptOutcome({ state: "pending", attempted: false }, { state: "pending", error: "Offline; not sent.", unknownError: "Offline; delivery is unknown." });
  expect(pending).toEqual({ state: "pending", attempted: false, error: "Offline; not sent." });

  const unknown = failedAttemptOutcome({ state: "uncertain", attempted: true }, { state: "pending", error: "Offline; not sent.", unknownError: "Offline; delivery is unknown." });
  expect(unknown).toEqual({ state: "uncertain", attempted: true, error: "Offline; delivery is unknown." });

  const attempted = failedAttemptOutcome({ state: "pending", attempted: true }, { state: "rejected", error: "not accepted", unknownError: "latest attempt was not accepted, but delivery is unknown" });
  expect(attempted.state).toBe("uncertain");
  expect(attempted.error).toContain("delivery is unknown");

  const sending = failedAttemptOutcome({ state: "sending", attempted: true }, { state: "pending", error: "not sent", unknownError: "still unknown" });
  expect(sending).toEqual({ state: "uncertain", attempted: true, error: "still unknown" });
});

test("storage rows that cannot be trusted are ignored rather than repaired by guesswork", () => {
  expect(readOutboxItem(null)).toBeNull();
  expect(readOutboxItem({})).toBeNull();
  expect(readOutboxItem({ ...item(), version: 2 })).toBeNull();
  expect(readOutboxItem({ ...item(), id: "../escape" })).toBeNull();
  expect(readOutboxItem({ ...item(), state: "done" })).toBeNull();
  expect(readOutboxItem({ ...item(), payload: { type: "reframe" } })).toBeNull();
  expect(readOutboxItem({ ...item(), attempted: "no" })).toBeNull();
  expect(readOutboxItem({ ...item(), attachmentNames: [1] })).toBeNull();
  expect(readOutboxItem({ ...item(), revision: -1 })).toBeNull();
  expect(readOutboxItem({ ...item(), revision: 1.5 })).toBeNull();
  expect(readOutboxItem({ ...item(), revision: "1" })).toBeNull();
  expect(readOutboxItem(safe(item()))?.id).toBe("id-1");
  const { revision: _revision, ...legacy } = safe(item()) as Record<string, unknown>;
  expect(readOutboxItem(legacy)?.revision).toBe(0);
});

test("the queue refuses duplicates and a full queue instead of dropping a message", () => {
  const first = item("id-1");
  const duplicate = addOutbox([first], item("id-1"));
  expect(duplicate.ok).toBe(false);
  expect(duplicate.items).toHaveLength(1);

  const full = Array.from({ length: OUTBOX_LIMIT }, (_, i) => item(`id-${i}`, { createdAt: i + 1, updatedAt: i + 1 }));
  const refused = addOutbox(full, item("id-overflow", { createdAt: OUTBOX_LIMIT + 1, updatedAt: OUTBOX_LIMIT + 1 }));
  expect(refused.ok).toBe(false);
  expect(refused.items).toHaveLength(OUTBOX_LIMIT);
  expect(addOutbox([first], item("id-2")).ok).toBe(true);
});

test("a message is bound to the device that queued or first attempted it", () => {
  expect(checkOutboxIdentity({ device: null }, null)).toEqual({ ok: false, reason: expect.stringContaining("not paired") });
  expect(checkOutboxIdentity({ device: null }, "device-a")).toEqual({ ok: true, bind: true });
  expect(checkOutboxIdentity({ device: "device-a" }, "device-a")).toEqual({ ok: true, bind: false });
  const changed = checkOutboxIdentity({ device: "device-a" }, "device-b");
  expect(changed.ok).toBe(false);
  if (!changed.ok) expect(changed.reason).toContain("different paired device");
});

test("only pending and uncertain items are retryable; labels keep unknown delivery distinct", () => {
  expect(retryable({ state: "pending" })).toBe(true);
  expect(retryable({ state: "uncertain" })).toBe(true);
  expect(retryable({ state: "sending" })).toBe(false);
  expect(retryable({ state: "rejected" })).toBe(false);
  expect(retryable({ state: "blocked" })).toBe(false);
  expect(outboxStateLabel("pending")).toBe("Not sent");
  expect(outboxStateLabel("uncertain")).toBe("Delivery unknown");
  expect(outboxStateLabel("rejected")).toBe("Not accepted");
  expect(outboxStateLabel("blocked")).toBe("Needs attention");
});

test("a recent sending row is left alone, while a stale claim can be retried", () => {
  const now = 100_000;
  expect(outboxRetryAllowed({ state: "pending", updatedAt: now }, now)).toBe(true);
  expect(outboxRetryAllowed({ state: "uncertain", updatedAt: now }, now)).toBe(true);
  expect(outboxRetryAllowed({ state: "rejected", updatedAt: now }, now)).toBe(false);
  expect(outboxRetryAllowed({ state: "sending", updatedAt: now - 1 }, now)).toBe(false);
  expect(outboxRetryAllowed({ state: "sending", updatedAt: now - OUTBOX_SENDING_STALE_MS }, now)).toBe(false);
  expect(outboxRetryAllowed({ state: "sending", updatedAt: now - OUTBOX_SENDING_STALE_MS - 1 }, now)).toBe(true);
});

test("removing an item never mutates the rest of the queue", () => {
  const one = item("id-1", { createdAt: 1_000, updatedAt: 1_000 });
  const two = item("id-2", { createdAt: 2_000, updatedAt: 2_000 });
  const removed:string[]=[];
  const nodes=['id-1','id-2'].map(deliveryId=>({dataset:{deliveryId},remove(){removed.push(deliveryId)}}));
  clearDeliveryNotice(nodes,'id-1');expect(removed).toEqual(['id-1']);
  const left = removeOutbox([one, two], "id-1");
  expect(left.map((x) => x.id)).toEqual(["id-2"]);
  expect(one.id).toBe("id-1");
  expect(two.payload).toEqual(payload());
});

test("creating an item rejects an invalid id and a payload that cannot be queued", () => {
  expect(() => createOutboxItem({ id: "bad id", payload: payload(), target: "Home", device: null })).toThrow("id is invalid");
  expect(() => createOutboxItem({ id: "ok", payload: payload("x".repeat(OUTBOX_TEXT_CHARS + 1)), target: "Home", device: null })).toThrow("longer");
  expect(() => createOutboxItem({ id: "ok", payload: { type: "say", text: "ok", blob: "x".repeat(OUTBOX_ITEM_BYTES) }, target: "Home", device: null })).toThrow("too large");
});
