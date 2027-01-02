export interface CoreCommand {
  cmd: string;
  prefixArgs: string[];
  kind: "binary" | "source";
  cwd?: string;
}

export interface CoreStatus {
  state: "stopped" | "starting" | "running" | "stopping" | "error";
  url: string;
  loopbackUrl: string;
  version: string | null;
  pid: number | null;
  error: string | null;
}

export function resolveCoreCommand(options: {
  appRoot: string;
  resourcesPath?: string;
  isPackaged: boolean;
}): CoreCommand;

export class CoreManager {
  constructor(options: { appRoot: string; resourcesPath?: string; isPackaged: boolean });
  resolveOpenUrl(command: CoreCommand): string;
  checkRunning(): Promise<CoreStatus | null>;
  ensureStarted(): Promise<CoreStatus>;
  stopIfOwned(): Promise<void>;
  stopAny(): Promise<void>;
  restart(): Promise<CoreStatus>;
  getStatus(): CoreStatus;
}
