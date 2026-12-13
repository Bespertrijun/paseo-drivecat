import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentLabel } from "../server/config";
import type { AgentGateway, AgentSnapshotLike, PermissionResponse } from "../server/gateway";

export function makeAgent(id: string, overrides: Partial<AgentSnapshotLike> = {}): AgentSnapshotLike {
  return {
    id,
    provider: "claude",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    archivedAt: null,
    labels: {},
    capabilities: { supportsMcpServers: true },
    ...overrides,
  };
}

/** In-memory Paseo: agents, sends (deduplicated per agent + messageId like the daemon), answers, reloads. */
export class FakeGateway implements AgentGateway {
  readonly agents = new Map<string, AgentSnapshotLike>();
  readonly sent: Array<{ agentId: string; text: string; messageId: string }> = [];
  readonly responses: Array<{ agentId: string; requestId: string; response: PermissionResponse }> = [];
  readonly reloads: string[] = [];
  failSends = 0;
  /** Sends that arrive but whose reply is lost: recorded, then throw. */
  lostReplies = 0;
  private readonly seenMessageIds = new Set<string>();

  add(agent: AgentSnapshotLike): void {
    this.agents.set(agent.id, agent);
  }

  update(id: string, change: Partial<AgentSnapshotLike>): void {
    const agent = this.agents.get(id);
    if (agent) this.agents.set(id, { ...agent, ...change });
  }

  async get(agentId: string): Promise<AgentSnapshotLike | null> {
    const agent = this.agents.get(agentId);
    return agent ? structuredClone(agent) : null;
  }

  async findByLabel(label: AgentLabel): Promise<AgentSnapshotLike | null> {
    for (const agent of this.agents.values()) {
      if (!agent.archivedAt && agent.labels?.[label.key] === label.value) return structuredClone(agent);
    }
    return null;
  }

  async send(agentId: string, text: string, messageId: string): Promise<void> {
    if (this.failSends > 0) {
      this.failSends -= 1;
      throw new Error("daemon unavailable");
    }
    const receipt = `${agentId}\u0000${messageId}`;
    if (this.seenMessageIds.has(receipt)) return;
    this.seenMessageIds.add(receipt);
    this.sent.push({ agentId, text, messageId });
    if (this.lostReplies > 0) {
      this.lostReplies -= 1;
      throw new Error("reply lost");
    }
  }

  async respond(agentId: string, requestId: string, response: PermissionResponse): Promise<void> {
    this.responses.push({ agentId, requestId, response });
    const agent = this.agents.get(agentId);
    if (agent) {
      this.agents.set(agentId, {
        ...agent,
        pendingPermissions: agent.pendingPermissions.filter((pending) => pending.id !== requestId),
      });
    }
  }

  async reload(agentId: string): Promise<void> {
    this.reloads.push(agentId);
  }
}

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const tempDirs: string[] = [];
process.on("exit", () => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A fresh directory under the OS temp dir, removed when the test process exits. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
