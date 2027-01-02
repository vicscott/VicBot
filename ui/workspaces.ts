import { connectionBase } from "../src/connection";
import { uuid } from "./core/uuid";

export interface Summary {
  hostId: string;
  hostName?: string;
  device: string;
  unread: number;
  running: number;
  pending: number;
  conversationId?: string;
}
export interface Workspace {
  id: string;
  base: string;
  credential: string | null;
  hostId?: string;
  hostName?: string;
  device?: string;
  alias?: string;
  pinned?: boolean;
  expired?: boolean;
}
export const PREFIX = "vicbot.workspace.";
export const DEFAULT = "vicbot.defaultWorkspace";
export const sameSession = (a: Workspace, b?: Workspace) =>
  !!b &&
  a.id === b.id &&
  a.base === b.base &&
  a.credential === b.credential &&
  a.expired === b.expired &&
  (!a.hostId || (a.hostId === b.hostId && a.device === b.device));

/** Independent keys avoid losing an unrelated host when two windows pair concurrently. */
export class Directory {
  constructor(private storage: Storage) {}
  get(id: string): Workspace | undefined {
    try {
      const row: Workspace = JSON.parse(this.storage.getItem(PREFIX + id) ?? "null");
      if (
        row &&
        row.id === id &&
        /^[\w-]+$/.test(id) &&
        connectionBase(row.base) === row.base &&
        (row.credential === null || typeof row.credential === "string") &&
        (!!row.base || id === "home")
      )
        return row;
    } catch {
      /* A damaged remote record must never become a local credential. */
    }
  }
  list(): Workspace[] {
    const rows: Workspace[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      const row = key?.startsWith(PREFIX) && this.get(key.slice(PREFIX.length));
      if (row) rows.push(row);
    }
    return rows.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || a.id.localeCompare(b.id));
  }
  save(row: Workspace) {
    this.storage.setItem(PREFIX + row.id, JSON.stringify(row));
    return row;
  }
  update(row: Workspace, change: Partial<Workspace>) {
    const latest = this.get(row.id);
    if (!latest || !sameSession(row, latest)) throw new Error("Workspace changed");
    return this.save({ ...latest, ...change });
  }
  remove(id: string) {
    this.storage.removeItem(PREFIX + id);
    if (this.preferred === id) this.preferred = "";
  }
  get preferred() {
    return this.storage.getItem(DEFAULT) ?? "";
  }
  set preferred(id: string) {
    this.storage.setItem(DEFAULT, id);
  }
  init(native: boolean) {
    const old = this.storage.getItem("vicbot.serverUrl");
    const credential = this.storage.getItem("vicbot.token");
    if (!native && !this.get("home")) this.save({ id: "home", base: "", credential: old ? null : credential });
    if (old && !this.get("legacy")) {
      let base = "";
      try {
        base = connectionBase(old);
      } catch {
        /* Ignore invalid legacy host. */
      }
      if (base) {
        this.save({ id: "legacy", base, credential });
        this.preferred = "legacy";
      }
    }
    if (!native && !this.preferred) this.preferred = "home";
    this.storage.removeItem("vicbot.token");
    this.storage.removeItem("vicbot.serverUrl");
  }
  add(base: string, credential: string | null, summary: Summary) {
    const prior =
      this.list().find((w) => w.base === base && w.hostId === summary.hostId && w.device === summary.device) ??
      this.list().find((w) => w.base === base && w.expired && (!w.hostId || w.hostId === summary.hostId));
    const id = !base ? "home" : prior?.device === summary.device ? prior.id : uuid();
    const row = this.save({
      id,
      base,
      credential,
      hostId: summary.hostId,
      hostName: summary.hostName || prior?.hostName,
      device: summary.device,
      alias: prior?.alias,
      pinned: prior?.pinned,
    });
    if (!this.preferred || this.preferred === prior?.id) this.preferred = id;
    if (prior && prior.id !== id) this.remove(prior.id);
    return row;
  }
}

export function scopedPath(path: string, row: Workspace) {
  if (!row.hostId || !row.device) throw new Error("Unverified workspace");
  return `${path}${path.includes("?") ? "&" : "?"}_workspace=${encodeURIComponent(`${row.hostId}:${row.device}`)}`;
}
export class WorkspaceError extends Error {
  constructor(readonly status: number) {
    super(`Workspace HTTP ${status}`);
  }
}
export async function summaryOf(row: Workspace, request = fetch): Promise<Summary> {
  if (row.expired) throw new WorkspaceError(401);
  const path = "/v1/workspace";
  const res = await request(row.base + (row.hostId ? scopedPath(path, row) : path), {
    headers: row.credential ? { authorization: `Bearer ${row.credential}` } : {},
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new WorkspaceError(res.status);
  const s = (await res.json()) as Summary;
  if (
    typeof s?.hostId !== "string" ||
    !s.hostId ||
    typeof s.device !== "string" ||
    !s.device ||
    ![s.pending, s.running, s.unread].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    (s.conversationId != null && typeof s.conversationId !== "string")
  )
    throw new WorkspaceError(502);
  if (row.hostId && (row.hostId !== s.hostId || row.device !== s.device)) throw new WorkspaceError(409);
  return s;
}
