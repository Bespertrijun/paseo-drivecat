import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { AgentLabel } from "./config";

export type PaseoApiLike = PluginHookContext["paseo"];

/** The fields of an agent snapshot the plugin reads. */
export interface AgentSnapshotLike {
  id: string;
  provider: string;
  status: string;
  activeTurn?: unknown;
  pendingPermissions: ReadonlyArray<{ id: string }>;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  capabilities?: { supportsMcpServers?: boolean } | null;
}

export type PermissionResponse =
  | { behavior: "allow" }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/** Everything the plugin asks of Paseo. Tests use a fake. */
export interface AgentGateway {
  get(agentId: string): Promise<AgentSnapshotLike | null>;
  findByLabel(label: AgentLabel): Promise<AgentSnapshotLike | null>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  respond(agentId: string, requestId: string, response: PermissionResponse): Promise<void>;
  reload(agentId: string): Promise<void>;
}

export function paseoGateway(paseo: PaseoApiLike): AgentGateway {
  return {
    async get(agentId) {
      const result = await paseo.agents.ref(agentId).refresh();
      return (result?.agent as AgentSnapshotLike | undefined) ?? null;
    },
    async findByLabel(label) {
      const result = await paseo.agents.list({
        filter: { labels: { [label.key]: label.value }, includeArchived: false },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 10 },
      });
      const agents = result.entries.map((entry) => entry.agent as AgentSnapshotLike);
      return agents.find((agent) => !agent.archivedAt) ?? null;
    },
    async send(agentId, text, messageId) {
      // The idle gate checks first, but a user message can still land between that check and
      // this send. "queue" is for agent senders only; "steer" joins a turn that just started
      // (Claude / Codex / OpenCode) instead of replacing it, and starts a turn when idle.
      await paseo.agents.ref(agentId).send(text, { messageId, activeTurnBehavior: "steer" });
    },
    async respond(agentId, requestId, response) {
      await paseo.agents.ref(agentId).respondToPermission({ requestId, response });
    },
    async reload(agentId) {
      await paseo.agents.ref(agentId).reload();
    },
  };
}

export type Deliverability =
  | { ok: true }
  | { ok: false; reason: "busy" | "permission" | "archived" | "unavailable"; detail: string };

/**
 * The idle gate. A send without an agent sender can replace a running turn and clears pending
 * permissions, so the plugin only sends when there is nothing to interrupt: no turn, no
 * permission prompt. `closed` is an agent whose idle runtime Paseo collected; a send resumes it.
 */
export function deliverability(agent: AgentSnapshotLike): Deliverability {
  if (agent.archivedAt) return { ok: false, reason: "archived", detail: "绑定的 Agent 已归档" };
  if (agent.activeTurn || agent.status === "running" || agent.status === "initializing") {
    return { ok: false, reason: "busy", detail: "Agent 正在工作" };
  }
  if (agent.pendingPermissions.length > 0) {
    return { ok: false, reason: "permission", detail: "Agent 有待处理的权限请求" };
  }
  if (agent.status === "idle" || agent.status === "closed") return { ok: true };
  return { ok: false, reason: "unavailable", detail: `Agent 状态为 ${agent.status}` };
}
