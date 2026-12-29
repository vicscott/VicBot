/**
 * Small, strict argument parser for `vic pro …`.
 *
 * Every action declares the flags it accepts before it touches a file. A misspelt flag is an error
 * rather than a silently ignored option, which matters when the next step may compile or edit a
 * project.
 */

export interface ParsedArgs {
  rest: string[];
  values: Map<string, string>;
  set: Set<string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const rest: string[] = [];
  const values = new Map<string, string>();
  const set = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--") || token === "--") {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 2) {
      values.set(token.slice(2, eq), token.slice(eq + 1));
      continue;
    }
    const name = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(name, next);
      i++;
    } else {
      set.add(name);
    }
  }
  return { rest, values, set };
}

export function allowOnly(parsed: ParsedArgs, allowed: readonly string[]): void {
  for (const name of [...parsed.values.keys(), ...parsed.set]) {
    if (!allowed.includes(name)) throw new Error(`unknown option --${name}`);
  }
}

export function textFlag(parsed: ParsedArgs, name: string): string | undefined {
  return parsed.values.get(name);
}

export function numberFlag(parsed: ParsedArgs, name: string, fallback: number, min: number, max: number): number {
  const raw = parsed.values.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  return value;
}

export function requiredTextFlag(parsed: ParsedArgs, name: string): string {
  const value = parsed.values.get(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}
