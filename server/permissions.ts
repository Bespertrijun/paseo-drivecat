import type { ToolCatalog } from "./tools";

/**
 * What the plugin reads from a permission request. Mirrors the fields of Paseo's
 * AgentPermissionRequest that providers fill in.
 */
export interface PermissionRequestLike {
  id: string;
  provider: string;
  name: string;
  kind?: string;
  title?: string;
  description?: string;
  metadata?: Record<string, unknown> | null;
}

export type PermissionClass =
  | { kind: "dc_safe"; tool: string }
  | { kind: "dc_destructive"; tool: string }
  | { kind: "dc_unknown"; reason: string }
  | { kind: "other" };

export type PermissionAction = "allow" | "deny_now" | "deny_after_timeout" | "ignore";

/** OpenCode's MCP tool key: each part with characters outside [A-Za-z0-9_-] replaced by "_". */
export function openCodeToolKey(server: string, tool: string): string {
  const normalize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${normalize(server)}_${normalize(tool)}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function byTool(tool: string, catalog: ToolCatalog): PermissionClass {
  if (catalog.destructive.has(tool)) return { kind: "dc_destructive", tool };
  if (catalog.names.has(tool)) return { kind: "dc_safe", tool };
  return { kind: "dc_unknown", reason: `未知的 DriveCat 工具 ${tool}` };
}

/** Finds which known tools a free-text approval message mentions. */
function classifyByText(text: string, catalog: ToolCatalog): PermissionClass {
  const quoted = /run tool "([^"]+)"/.exec(text);
  if (quoted?.[1]) return byTool(quoted[1], catalog);
  const mentioned = [...catalog.names].filter((name) =>
    new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(name)}([^A-Za-z0-9_]|$)`).test(text),
  );
  const destructive = mentioned.find((name) => catalog.destructive.has(name));
  if (destructive) return { kind: "dc_destructive", tool: destructive };
  if (mentioned.length === 1) return { kind: "dc_safe", tool: mentioned[0]! };
  return { kind: "dc_unknown", reason: "无法从审批说明里认出是哪个 DriveCat 工具" };
}

/**
 * Decides whether a permission request is a call to the bound DriveCat MCP server, and which tool.
 *
 * - Claude: `name` is `mcp__<server>__<tool>`.
 * - OpenCode: `name` is `<server>_<tool>` (both parts normalized).
 * - Codex: MCP approvals arrive as `CodexMcpElicitation` with `metadata.serverName`; the tool
 *   is only in Codex's message, `Allow <server> to run tool "<tool>"?`.
 * - Anything else (ACP providers): `name` or `title` shaped like one of the above, or
 *   `<server>/<tool>`, `<server>.<tool>`, `<server>:<tool>`.
 */
export function classifyPermission(
  request: PermissionRequestLike,
  serverName: string,
  catalog: ToolCatalog,
): PermissionClass {
  if (request.kind && request.kind !== "tool") return { kind: "other" };
  const name = request.name ?? "";

  const claudePrefix = `mcp__${serverName}__`;
  if (name.startsWith(claudePrefix)) return byTool(name.slice(claudePrefix.length), catalog);

  if (name === "CodexMcpElicitation") {
    if (request.metadata?.serverName !== serverName) return { kind: "other" };
    return classifyByText(`${request.description ?? ""}\n${request.title ?? ""}`, catalog);
  }

  for (const tool of catalog.names) {
    if (name === openCodeToolKey(serverName, tool)) return byTool(tool, catalog);
  }

  const shaped = new RegExp(
    `^(?:mcp__)?${escapeRegExp(serverName)}(?:__|_|/|\\.|:)([A-Za-z0-9_-]+)(?:\\s*\\(.*\\))?$`,
  );
  for (const candidate of [name, request.title ?? ""]) {
    const match = shaped.exec(candidate.trim());
    if (match?.[1]) return byTool(match[1], catalog);
  }

  // A request that names the server but in no shape we know: never auto-allow it.
  const serverToken = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(serverName)}([^A-Za-z0-9_-]|$)`);
  if (request.provider !== "claude" && request.provider !== "codex" && request.provider !== "opencode") {
    if (serverToken.test(name) || serverToken.test(request.title ?? "")) {
      return { kind: "dc_unknown", reason: "请求名里带有 DriveCat 服务器名，但认不出工具" };
    }
  }
  return { kind: "other" };
}

export interface PermissionDecisionInput {
  /** The request comes from the bound agent. */
  bound: boolean;
  /** The permission fallback switch. */
  enabled: boolean;
  /** The request belongs to a turn the plugin started (an unattended wake turn). */
  wakeTurn: boolean;
  classification: PermissionClass;
}

/**
 * | request                         | interactive turn | wake turn          |
 * |---------------------------------|------------------|--------------------|
 * | DriveCat tool, not destructive  | allow            | allow              |
 * | confirm_action / destructive    | leave to user    | deny now           |
 * | DriveCat, tool not recognized   | leave to user    | deny now           |
 * | anything else                   | leave to user    | deny after timeout |
 */
export function decidePermission(input: PermissionDecisionInput): PermissionAction {
  if (!input.bound || !input.enabled) return "ignore";
  switch (input.classification.kind) {
    case "dc_safe":
      return "allow";
    case "dc_destructive":
    case "dc_unknown":
      return input.wakeTurn ? "deny_now" : "ignore";
    case "other":
      return input.wakeTurn ? "deny_after_timeout" : "ignore";
  }
}

export function denyMessage(classification: PermissionClass, timeoutSeconds: number): string {
  if (classification.kind === "dc_destructive") {
    return (
      `DriveCat 插件：这是无人值守的自动唤醒回合，${classification.tool} 会真正执行高风险操作，必须等用户在场时确认，已自动拒绝。` +
      "不要重试；请在回复里列出待确认的操作（原样写出 description）和理由，留给用户决定。"
    );
  }
  if (classification.kind === "dc_unknown") {
    return (
      `DriveCat 插件：这是无人值守的自动唤醒回合，无法确认这次 DriveCat 调用是否安全（${classification.reason}），已自动拒绝。` +
      "请改用只读工具诊断，把需要用户处理的事写进回复。"
    );
  }
  const minutes = Math.max(1, Math.round(timeoutSeconds / 60));
  return (
    `DriveCat 插件：这是无人值守的自动唤醒回合，这个请求约 ${minutes} 分钟无人处理，已自动拒绝。` +
    "请只用 DriveCat 工具完成诊断，把需要用户处理的事写进回复。"
  );
}
