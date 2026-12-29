/** `#/task/<conversation>/<panel>/<branch>`: the address is the state, so Back and reload just work. */
export function path(): string[] {
  return location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
}

export function href(...parts: string[]): string {
  return `#/${parts.map(encodeURIComponent).join("/")}`;
}

export function go(...parts: string[]): void {
  location.hash = href(...parts);
}

/**
 * Addresses from before this page: a pairing link, and bookmarks to one conversation. The code is read
 * once and leaves the address bar, so it stays out of the history and out of screenshots.
 */
export function readOldAddress(search: string, hash: string): { pairCode: string; to: string | null } {
  const pairCode = (new URLSearchParams(hash.replace(/^#/, "")).get("pair") ?? "").trim().toUpperCase().slice(0, 24);
  const query = new URLSearchParams(search);
  const id = query.get("c") ?? query.get("task") ?? /^#(t[0-9a-f]{10})$/.exec(hash)?.[1];
  return { pairCode, to: id ? href("open", id) : hash.startsWith("#/") ? null : href("talk") };
}
