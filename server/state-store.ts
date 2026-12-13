import { mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { emptyWakeState, type WakePolicyState } from "./wake-policy";

export const PLUGIN_ID = "drivecat";

export interface PersistedState {
  version: 1;
  /** The bridge the cursor belongs to; another bridge starts over. */
  base: string | null;
  cursor: number | null;
  wake: WakePolicyState;
  /** Agents seen with supportsMcpServers: true, for providers outside the built-in list. */
  mcpCapable: Record<string, true>;
}

export function emptyState(): PersistedState {
  return { version: 1, base: null, cursor: null, wake: emptyWakeState(), mcpCapable: {} };
}

/** `$PASEO_HOME/plugin-data/drivecat`, like other plugins; `~/.paseo` when PASEO_HOME is unset. */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(home, "plugin-data", PLUGIN_ID);
}

function sanitize(raw: unknown): PersistedState {
  const state = emptyState();
  if (!raw || typeof raw !== "object") return state;
  const value = raw as Partial<PersistedState>;
  if (typeof value.base === "string") state.base = value.base;
  if (typeof value.cursor === "number" && Number.isFinite(value.cursor) && value.cursor >= 0) state.cursor = value.cursor;
  const wake = value.wake as Partial<WakePolicyState> | undefined;
  if (wake && typeof wake === "object") {
    state.wake = {
      batch: wake.batch && Array.isArray(wake.batch.events) ? wake.batch : null,
      outbox: wake.outbox && wake.outbox.batch && typeof wake.outbox.messageId === "string" ? wake.outbox : null,
      cooldowns: wake.cooldowns && typeof wake.cooldowns === "object" ? { ...wake.cooldowns } : {},
      wakeTimes: Array.isArray(wake.wakeTimes) ? wake.wakeTimes.filter((at) => typeof at === "number") : [],
      carriedSuppressed:
        typeof wake.carriedSuppressed === "number" && wake.carriedSuppressed > 0 ? Math.floor(wake.carriedSuppressed) : 0,
    };
  }
  if (value.mcpCapable && typeof value.mcpCapable === "object") {
    for (const [id, flag] of Object.entries(value.mcpCapable)) if (flag === true) state.mcpCapable[id] = true;
  }
  return state;
}

/** One small JSON file, written atomically (tmp + rename) and coalesced. */
export class StateStore {
  private state: PersistedState;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  readonly file: string;

  constructor(
    readonly dir: string,
    private readonly log: (message: string) => void = () => {},
    private readonly delayMs = 500,
  ) {
    this.file = path.join(dir, "state.json");
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      return sanitize(JSON.parse(readFileSync(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") this.log(`state file unreadable, starting fresh: ${String(error)}`);
      return emptyState();
    }
  }

  get(): PersistedState {
    return this.state;
  }

  update(change: (state: PersistedState) => void): void {
    change(this.state);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const text = JSON.stringify(this.state);
    this.writing = this.writing.then(async () => {
      try {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await writeFile(tmp, text, { mode: 0o600 });
        await rename(tmp, this.file);
      } catch (error) {
        this.log(`state write failed: ${String(error)}`);
      }
    });
    return this.writing;
  }
}
