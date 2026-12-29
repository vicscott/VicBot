export interface Section {
  name: string;
  text: string;
  /** Lower is cut first. Sections without a priority are never cut. */
  cutOrder?: number;
  /** Which end survives a cut. */
  keep?: "head" | "tail";
  /** Drop the whole section instead of emitting a sliced envelope. Used for untrusted file text. */
  whole?: boolean;
  /** Parallel results share their remaining space, preserving the source boundary of each excerpt. */
  partGroup?: string;
  excerpt?: (available: number) => string;
}

/** Cuts sections in a fixed order until the total fits, and reports what was cut. */
export function fitContext(sections: Section[], maxChars: number): { sections: Section[]; cut: string[] } {
  const out = sections.map((s) => ({ ...s }));
  const cut: string[] = [];
  let total = out.reduce((n, s) => n + s.text.length, 0);
  const order = out.filter((s) => s.cutOrder !== undefined).sort((a, b) => a.cutOrder! - b.cutOrder!);
  const allocated = new Set<string>();
  for (const s of order) {
    if (total <= maxChars) break;
    if (s.partGroup && s.excerpt) {
      if (allocated.has(s.partGroup)) continue;
      allocated.add(s.partGroup);
      // Short answers give unused space back to the longer parts. Keep the output in plan order.
      const parts = order.filter(p => p.partGroup === s.partGroup && p.excerpt).sort((a, b) => a.text.length - b.text.length);
      const before = parts.reduce((n, p) => n + p.text.length, 0);
      let available = Math.max(0, before - (total - maxChars));
      for (const [index, part] of parts.entries()) {
        const share = Math.floor(available / (parts.length - index));
        if (part.text.length > share) {
          const clipped = part.excerpt!(share);
          total -= part.text.length - clipped.length;
          part.text = clipped;
          cut.push(clipped ? `${part.name} (partly)` : part.name);
        }
        available -= part.text.length;
      }
      continue;
    }
    if (s.whole) {
      const before = s.text.length;
      s.text = "";
      total -= before;
      cut.push(s.name);
      continue;
    }
    const over = total - maxChars;
    const room = Math.max(0, s.text.length - over - 40);
    const before = s.text.length;
    s.text = room === 0 ? "" : s.keep === "tail" ? `[… cut]\n${s.text.slice(-room)}` : `${s.text.slice(0, room)}\n[… cut]`;
    total -= before - s.text.length;
    cut.push(room === 0 ? s.name : `${s.name} (partly)`);
  }
  return { sections: out, cut };
}
