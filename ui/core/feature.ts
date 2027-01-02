import type { Entry, IconName } from "./dom";
import { data, type Conversation, type Meta } from "./store";

export interface View {
  /** A path change inside the same page. Returning false asks for a full remount. */
  go?(path: string[]): boolean;
  destroy(): void;
}

/** A destination in the navigation. */
export interface Page {
  id: string;
  title(): string;
  icon: IconName;
  /** A world sets the colour temperature and owns the rail list. Other pages keep the current one. */
  world?: "talk" | "task";
  /** On a phone it sits in the top corner, because the tab bar has room only for the places people live in. */
  /** Deep links remain routable without adding a destination to the rail or tab bar. */
  secondary?: boolean;
  corner?: boolean;
  /** Absent means always available. Lets a page depend on what this daemon can do. */
  when?(meta: Meta): boolean;
  badge?(): number;
  rail?(host: HTMLElement): View;
  mount(host: HTMLElement, path: string[]): View;
}

export interface PanelContext {
  /** The Task's main conversation, or the Talk itself. */
  conversation: Conversation;
  /** The part whose own conversation is open beside the panel, if any. */
  branch(): string | null;
  openBranch(id: string | null): void;
  /** Runs after `branch()` changes. */
  onBranch(listener: () => void): void;
  openPanel(id: string): void;
}

/** One view of a conversation: board, brief, record. */
export interface Panel {
  id: string;
  title(): string;
  icon: IconName;
  worlds: ("talk" | "task")[];
  when?(meta: Meta): boolean;
  mount(host: HTMLElement, context: PanelContext): View;
}

/** One page inside Settings. */
export interface Section {
  id: string;
  group: "app" | "skills" | "plugins" | "host";
  title(): string;
  when?(meta: Meta): boolean;
  mount(host: HTMLElement): View;
}

/** Something offered on every page, such as search. */
export type HomePanel = Omit<Section, "group"> & { icon: IconName };

export interface Tool {
  id: string;
  title(): string;
  icon: IconName;
  when?(meta: Meta): boolean;
  open(): void;
}

/** Work that belongs to no page. It starts with the app and may put lines in the notice area. */
export interface Service {
  start?(): void;
  notices?(): Entry[];
}

/** Filled by features/index.ts, the one place that lists what the app contains. */
export const registry = { pages: [] as Page[], panels: [] as Panel[], homePanels: [] as HomePanel[], sections: [] as Section[], tools: [] as Tool[], services: [] as Service[] };

/** What this daemon can do and this device may see. */
export const usable = <T extends { when?(meta: Meta): boolean }>(items: T[]): T[] => items.filter((item) => !item.when || (data.meta && item.when(data.meta)));
