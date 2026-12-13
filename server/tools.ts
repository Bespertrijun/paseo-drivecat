/** The bridge tools the plugin knows, and which of them really execute a high-risk operation. */
export interface ToolCatalog {
  names: ReadonlySet<string>;
  destructive: ReadonlySet<string>;
  source: "bridge" | "fallback";
}

/** The only tool that executes a confirmed high-risk operation (PROTOCOL.md, 工具与注解). */
export const CONFIRM_TOOL = "confirm_action";

/** PROTOCOL.md v1 tool table; used until `GET BASE/tools` answers. */
export const FALLBACK_TOOL_NAMES: readonly string[] = [
  "drives_status",
  "list_dir",
  "search_files",
  "query_logs",
  "list_tasks",
  "list_rules",
  "recent_events",
  "make_dir",
  "rename_items",
  "move_items",
  "trigger_sync",
  "create_transfer",
  "task_action",
  "set_watch_rule",
  "job_action",
  "delete_items",
  CONFIRM_TOOL,
];

export const FALLBACK_CATALOG: ToolCatalog = {
  names: new Set(FALLBACK_TOOL_NAMES),
  destructive: new Set([CONFIRM_TOOL]),
  source: "fallback",
};

export interface BridgeToolInfo {
  name: string;
  annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean } | null;
}

/**
 * MCP annotation defaults: `destructiveHint` means something only when `readOnlyHint` is not true,
 * and then defaults to true. So a writing tool that does not say `destructiveHint: false` counts.
 */
export function isDestructive(annotations: BridgeToolInfo["annotations"]): boolean {
  if (annotations?.destructiveHint === true) return true;
  if (annotations?.readOnlyHint === true) return false;
  return annotations?.destructiveHint !== false;
}

/**
 * Builds the catalog from `GET BASE/tools`. The list is filtered by the key's tiers, so the
 * fallback names stay known too (a tool the key cannot call is still a DriveCat tool), and
 * `confirm_action` is destructive whatever the bridge says.
 */
export function catalogFromBridge(tools: readonly BridgeToolInfo[]): ToolCatalog {
  const names = new Set<string>(FALLBACK_TOOL_NAMES);
  const destructive = new Set<string>([CONFIRM_TOOL]);
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    names.add(tool.name);
    if (isDestructive(tool.annotations)) destructive.add(tool.name);
  }
  return { names, destructive, source: "bridge" };
}
