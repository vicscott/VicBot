export interface Item {
  key: string;
  dependsOn: string[];
}

/** Longest path from the brief, so a part always sits below everything it waits for. */
export function layers<T extends Item>(items: T[]): T[][] {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const depth = new Map<string, number>();
  const visit = (item: T, trail: Set<string>): number => {
    const known = depth.get(item.key);
    if (known !== undefined) return known;
    trail.add(item.key);
    // A name outside the board or a cycle in old data must not hang the page.
    const above = item.dependsOn.filter((key) => byKey.has(key) && !trail.has(key)).map((key) => visit(byKey.get(key)!, new Set(trail)));
    const own = above.length ? Math.max(...above) + 1 : 0;
    depth.set(item.key, own);
    return own;
  };
  const out: T[][] = [];
  for (const item of items) (out[visit(item, new Set())] ??= []).push(item);
  return out;
}

export interface Edge {
  /** Null is the brief above, or the delivery below. */
  from: string | null;
  to: string | null;
  /** Passes at least one layer it does not stop at. */
  skips: boolean;
}

export function edges(rows: Item[][]): Edge[] {
  const at = new Map(rows.flatMap((row, i) => row.map((item) => [item.key, i] as const)));
  const used = new Set<string>();
  const out: Edge[] = [];
  for (const [i, row] of rows.entries())
    for (const item of row) {
      const above = item.dependsOn.filter((key) => at.has(key) && at.get(key)! < i);
      if (!above.length) out.push({ from: null, to: item.key, skips: i > 0 });
      for (const key of above) {
        used.add(key);
        out.push({ from: key, to: item.key, skips: i - at.get(key)! > 1 });
      }
    }
  for (const [i, row] of rows.entries()) for (const item of row) if (!used.has(item.key)) out.push({ from: item.key, to: null, skips: i < rows.length - 1 });
  return out;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Right-angled lines that turn just above the part they enter, so parallel lines share one rail. */
export function wire(from: Box | null, to: Box | null, skips: boolean, frame: Box): string {
  const x1 = from ? from.x + from.w / 2 : to!.x + to!.w / 2;
  const y1 = from ? from.y + from.h : frame.y;
  const x2 = to ? to.x + to.w / 2 : x1;
  const y2 = to ? to.y : frame.y + frame.h;
  if (skips) {
    // The outer margin keeps a long line from looking like it stops at a part it only passes.
    const side = (x1 + x2) / 2 < frame.x + frame.w / 2 ? frame.x + 8 : frame.x + frame.w - 8;
    return from ? `M${x1} ${y1}V${y1 + 12}H${side}V${y2 - 12}H${x2}V${y2}` : `M${side} ${y1}V${y2 - 12}H${x2}V${y2}`;
  }
  return x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}V${y2 - 18}H${x2}V${y2}`;
}

/** On a phone the parts are a list and the lines run in its margin, like a transit map. */
export function lane(from: { x: number; y: number } | null, to: { x: number; y: number } | null, skips: boolean, frame: { top: number; bottom: number; spare: number }): string {
  const a = from ?? { x: to!.x, y: frame.top };
  const b = to ?? { x: a.x, y: frame.bottom };
  const turn = (x1: number, x2: number, y: number) => `V${y - Math.abs(x2 - x1)}L${x2} ${y}`;
  if (skips) return `M${a.x} ${a.y}L${frame.spare} ${a.y + Math.abs(frame.spare - a.x)}${turn(frame.spare, b.x, b.y)}`;
  return a.x === b.x ? `M${a.x} ${a.y}V${b.y}` : `M${a.x} ${a.y}${turn(a.x, b.x, b.y - 12)}V${b.y}`;
}
