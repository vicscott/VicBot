/**
 * IndexedDB storage for the client outbox. It stores the complete immutable request and display
 * metadata, never a device token. Each row is written before the network attempt, so a failed
 * response leaves a record. Queue bounds are enforced inside one read-write transaction: two tabs
 * cannot both observe a free slot and then exceed the limit. A removal is likewise checked against
 * the freshest row so a discard cannot race a send.
 */
import { addOutbox, outboxRetryAllowed, readOutboxItem, type OutboxItem } from "./outbox";

const DB_NAME = "vicbot-outbox";
const STORE = "items";
const VERSION = 1;

export type AddResult = { ok: true; items: OutboxItem[] } | { ok: false; reason: string; items: OutboxItem[] };
export type UpdateResult = { status: "updated"; item: OutboxItem } | { status: "missing" | "conflict" };
export type DeleteResult = "deleted" | "sending" | "missing" | "conflict";
export type RevisionDeleteResult = "deleted" | "missing" | "conflict";

export interface OutboxStore {
  all(): Promise<unknown[]>;
  add(item: OutboxItem): Promise<AddResult>;
  /** Compare-and-set: `expectedRevision` must still match the stored row. */
  update(item: OutboxItem, expectedRevision: number): Promise<UpdateResult>;
  put(item: OutboxItem): Promise<void>;
  delete(id: string): Promise<void>;
  deleteIfIdle(id: string, expectedRevision: number): Promise<DeleteResult>;
  /** Completion cleanup: remove only the exact revision this send claimed. */
  deleteIfRevision(id: string, expectedRevision: number): Promise<RevisionDeleteResult>;
}

function failure(request: IDBRequest | IDBTransaction): Error {
  const err = request.error;
  return err instanceof Error ? err : new Error("the outbox store failed");
}

function open(scope: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("this browser has no IndexedDB"));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(scope ? `${DB_NAME}:${scope}` : DB_NAME, VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(failure(req));
    req.onblocked = () => reject(new Error("the outbox is blocked by another open tab"));
  });
}

export async function openOutboxStore(scope = ''): Promise<OutboxStore> {
  const db = await open(scope);
  const done = (tx: IDBTransaction): Promise<void> =>
    new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure(tx));
      tx.onerror = () => reject(failure(tx));
    });
  return {
    all: () =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const req = tx.objectStore(STORE).getAll();
        req.onsuccess = () => resolve(req.result as unknown[]);
        req.onerror = () => reject(failure(req));
        tx.onabort = () => reject(failure(tx));
      }),
    add: (item) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const objects = tx.objectStore(STORE);
        const req = objects.getAll();
        let result: AddResult | null = null;
        req.onsuccess = () => {
          // Read and write in the same transaction. IndexedDB serializes read-write transactions on
          // one store, so another tab's insert is either visible here or waits until after this one.
          const rows = (req.result as unknown[]).map(readOutboxItem).filter((row): row is OutboxItem => !!row);
          const added = addOutbox(rows, item);
          const items = added.items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
          if (!added.ok) {
            result = { ok: false, reason: added.reason, items };
            return;
          }
          try {
            objects.put(item);
          } catch (err) {
            result = { ok: false, reason: `The message could not be stored: ${(err as Error).message}`, items };
            return;
          }
          result = { ok: true, items };
        };
        req.onerror = () => reject(failure(req));
        tx.oncomplete = () => (result ? resolve(result) : reject(new Error("the outbox store did not complete")));
        tx.onabort = () => reject(failure(tx));
        tx.onerror = () => reject(failure(tx));
      }),
    update: (item, expectedRevision) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const objects = tx.objectStore(STORE);
        const req = objects.get(item.id);
        let result: UpdateResult | null = null;
        req.onsuccess = () => {
          // Never resurrect a row another tab discarded or overwrite a newer state. This is the
          // claim step: IndexedDB serializes read-write transactions, so only one tab can move a
          // given revision forward. It works even where Web Locks are unavailable.
          if (req.result === undefined) {
            result = { status: "missing" };
            return;
          }
          const current = readOutboxItem(req.result);
          if (!current || current.revision !== expectedRevision) {
            result = { status: "conflict" };
            return;
          }
          const next: OutboxItem = { ...item, revision: current.revision + 1 };
          try {
            objects.put(next);
            result = { status: "updated", item: next };
          } catch (err) {
            reject(err);
          }
        };
        req.onerror = () => reject(failure(req));
        tx.oncomplete = () => (result ? resolve(result) : reject(new Error("the outbox store did not complete")));
        tx.onabort = () => reject(failure(tx));
        tx.onerror = () => reject(failure(tx));
      }),
    async put(item) {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(item);
      await done(tx);
    },
    async delete(id) {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(id);
      await done(tx);
    },
    deleteIfRevision: (id, expectedRevision) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const objects = tx.objectStore(STORE);
        const req = objects.get(id);
        let result: RevisionDeleteResult | null = null;
        req.onsuccess = () => {
          if (req.result === undefined) {
            result = "missing";
            return;
          }
          const row = readOutboxItem(req.result);
          if (!row || row.revision !== expectedRevision) {
            result = "conflict";
            return;
          }
          objects.delete(id);
          result = "deleted";
        };
        req.onerror = () => reject(failure(req));
        tx.oncomplete = () => (result ? resolve(result) : reject(new Error("the outbox store did not complete")));
        tx.onabort = () => reject(failure(tx));
        tx.onerror = () => reject(failure(tx));
      }),
    deleteIfIdle: (id, expectedRevision) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const objects = tx.objectStore(STORE);
        const req = objects.get(id);
        let result: DeleteResult | null = null;
        req.onsuccess = () => {
          if (req.result === undefined) {
            result = "missing";
            return;
          }
          const row = readOutboxItem(req.result);
          if (!row || row.revision !== expectedRevision) {
            // The tab's confirmation was based on an older state. Do not delete; let it refresh
            // and ask again if the fresh row is still discardable.
            result = "conflict";
            return;
          }
          if (row.state === "sending" && !outboxRetryAllowed(row)) {
            result = "sending";
            return;
          }
          objects.delete(id);
          result = "deleted";
        };
        req.onerror = () => reject(failure(req));
        tx.oncomplete = () => (result ? resolve(result) : reject(new Error("the outbox store did not complete")));
        tx.onabort = () => reject(failure(tx));
        tx.onerror = () => reject(failure(tx));
      }),
  };
}
