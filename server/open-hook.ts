import { authorizationHeader, isBoundAgent, type RuntimeConfig } from "./config";

/** Providers whose Paseo adapter declares MCP server support unconditionally (0.18.1). */
export const MCP_PROVIDERS: ReadonlySet<string> = new Set(["claude", "codex", "opencode", "omp", "copilot"]);

/** The part of Paseo's agent.open.before request the plugin reads or changes. */
export interface OpenRequestLike {
  agentId: string;
  provider: string;
  purpose: "interactive" | "history";
  labels: Readonly<Record<string, string>>;
  mcpServers: Record<string, unknown>;
  appendSystemPrompt?: string[];
}

export type OpenSkipReason =
  | "disabled"
  | "not_configured"
  | "not_bound"
  | "history"
  | "mcp_unsupported"
  | "name_taken";

export type OpenDecision<Request> =
  | { inject: true; result: Request }
  | { inject: false; reason: OpenSkipReason };

/**
 * Whether the bound agent's provider takes MCP servers. Injecting into one that does not fails
 * the open ("Provider X does not support MCP servers"), so unknown means no.
 */
export function providerTakesMcp(provider: string, observedCapable: boolean | undefined): boolean {
  if (observedCapable === true) return true;
  return MCP_PROVIDERS.has(provider);
}

export function systemPrompt(serverName: string): string {
  return [
    `## DriveCat（MCP 服务器 \`${serverName}\`）`,
    `你可以用 \`${serverName}\` 的工具查看和管理用户的 DriveCat 网盘（状态、日志、任务、同步规则、文件整理）。纪律：`,
    "1. 先用只读工具（drives_status、query_logs、list_tasks、recent_events 等）查清楚，再决定要不要动手；不要猜。",
    "2. 高风险操作是两步的：第一次调用只返回确认单（needs_confirmation、confirm_token、description）。" +
      "必须把 description 原样告诉用户，得到明确同意后才能调用 confirm_action，且 description 要原样照抄。不要替用户确认。",
    "3. 以 [DriveCat 事件提醒] 开头的消息是插件在无人值守时自动发来的：先调用 recent_events 看详情，" +
      "能安全处理的（重试、触发同步等）可以处理，需要确认的只列出来留给用户；最后用几句话总结做了什么、还剩什么。",
    "4. 回复里不要大段粘贴工具返回的原始数据，只写结论和关键数字。",
    "5. 工具返回 isError 或权限不足时，如实说明，不要换个工具绕过去。",
  ].join("\n");
}

/**
 * Pure decision for agent.open.before. Never throws for well-formed input and never touches the
 * network; returns the changed request only for the bound agent.
 */
export function decideOpen<Request extends OpenRequestLike>(
  request: Request,
  config: RuntimeConfig,
  observedCapable: boolean | undefined,
): OpenDecision<Request> {
  if (!config.injectMcp) return { inject: false, reason: "disabled" };
  if (!config.configured || !config.endpoints) return { inject: false, reason: "not_configured" };
  if (!isBoundAgent(config, request.agentId, request.labels)) return { inject: false, reason: "not_bound" };
  if (request.purpose !== "interactive") return { inject: false, reason: "history" };
  if (!providerTakesMcp(request.provider, observedCapable)) return { inject: false, reason: "mcp_unsupported" };
  if (Object.hasOwn(request.mcpServers ?? {}, config.mcpServerName)) return { inject: false, reason: "name_taken" };

  const result: Request = {
    ...request,
    mcpServers: {
      ...request.mcpServers,
      [config.mcpServerName]: {
        type: "http",
        url: config.endpoints.mcp,
        headers: { Authorization: authorizationHeader(config.apiKey) },
      },
    },
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), systemPrompt(config.mcpServerName)],
  };
  return { inject: true, result };
}
