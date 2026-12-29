/** Hosts may supply their own revision source. Zero disables snapshot reuse. */
import { memoryEpoch } from "../knowledge/graph";

export type MemoryEpochSource = () => string | null;

let source: MemoryEpochSource | null = null;

export function setMemoryEpochSource(next: MemoryEpochSource | null): void {
  source = next;
}

/** A failed revision check must invalidate cached decisions. */
export function configuredMemoryEpoch(): string | null {
  try {
    return source ? source() : String(memoryEpoch());
  } catch {
    // A graph failure is a gap in that source, not a reason to answer from an invalid snapshot.
    return "0";
  }
}
