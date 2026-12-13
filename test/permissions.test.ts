import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyPermission,
  decidePermission,
  denyMessage,
  openCodeToolKey,
  type PermissionClass,
  type PermissionRequestLike,
} from "../server/permissions";
import { catalogFromBridge, FALLBACK_CATALOG, isDestructive } from "../server/tools";

const req = (overrides: Partial<PermissionRequestLike>): PermissionRequestLike => ({
  id: "p1",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  ...overrides,
});
const classify = (overrides: Partial<PermissionRequestLike>, server = "drivecat") =>
  classifyPermission(req(overrides), server, FALLBACK_CATALOG);

test("claude: mcp__<server>__<tool>", () => {
  assert.deepEqual(classify({ name: "mcp__drivecat__list_dir" }), { kind: "dc_safe", tool: "list_dir" });
  assert.deepEqual(classify({ name: "mcp__drivecat__delete_items" }), { kind: "dc_safe", tool: "delete_items" });
  assert.deepEqual(classify({ name: "mcp__drivecat__confirm_action" }), { kind: "dc_destructive", tool: "confirm_action" });
  assert.equal(classify({ name: "mcp__drivecat__new_tool" }).kind, "dc_unknown");
  assert.deepEqual(classify({ name: "mcp__other__list_dir" }), { kind: "other" });
  assert.deepEqual(classify({ name: "Bash", description: "curl drivecat list_dir" }), { kind: "other" });
  assert.deepEqual(classify({ name: "mcp__dc_home__list_dir" }, "dc_home"), { kind: "dc_safe", tool: "list_dir" });
});

test("opencode: <server>_<tool>", () => {
  assert.equal(openCodeToolKey("drivecat", "list_dir"), "drivecat_list_dir");
  assert.equal(openCodeToolKey("my.server", "a-b"), "my_server_a-b");
  assert.deepEqual(classify({ provider: "opencode", name: "drivecat_trigger_sync" }), { kind: "dc_safe", tool: "trigger_sync" });
  assert.deepEqual(classify({ provider: "opencode", name: "drivecat_confirm_action" }), {
    kind: "dc_destructive",
    tool: "confirm_action",
  });
  assert.deepEqual(classify({ provider: "opencode", name: "bash" }), { kind: "other" });
  assert.deepEqual(classify({ provider: "opencode", name: "edit" }), { kind: "other" });
});

test("codex: CodexMcpElicitation with serverName, tool from the approval message", () => {
  const codex = (description: string, serverName = "drivecat") =>
    classify({
      provider: "codex",
      name: "CodexMcpElicitation",
      title: `MCP approval: ${serverName}`,
      description,
      metadata: { serverName, threadId: "t" },
    });
  assert.deepEqual(codex('Allow drivecat to run tool "list_dir"?'), { kind: "dc_safe", tool: "list_dir" });
  assert.deepEqual(codex('Allow drivecat to run tool "confirm_action"?'), { kind: "dc_destructive", tool: "confirm_action" });
  assert.equal(codex('Allow drivecat to run tool "brand_new"?').kind, "dc_unknown");
  assert.deepEqual(codex("Approve list_dir?"), { kind: "dc_safe", tool: "list_dir" });
  assert.deepEqual(codex("list_dir then confirm_action"), { kind: "dc_destructive", tool: "confirm_action" });
  assert.equal(codex("list_dir or move_items").kind, "dc_unknown", "ambiguous text is never allowed");
  assert.equal(codex("Allow?").kind, "dc_unknown");
  assert.deepEqual(codex('Allow other to run tool "list_dir"?', "other"), { kind: "other" });
  assert.deepEqual(classify({ provider: "codex", name: "CodexBash" }), { kind: "other" });
});

test("ACP and others: name/title shaped like server+tool; server-only mentions are unknown", () => {
  assert.deepEqual(classify({ provider: "kimi", name: "other", title: "drivecat/list_dir" }), { kind: "dc_safe", tool: "list_dir" });
  assert.deepEqual(classify({ provider: "kimi", name: "drivecat.confirm_action" }), {
    kind: "dc_destructive",
    tool: "confirm_action",
  });
  assert.deepEqual(classify({ provider: "qoder", name: "execute", title: "mcp__drivecat__query_logs (MCP)" }), {
    kind: "dc_safe",
    tool: "query_logs",
  });
  assert.equal(classify({ provider: "kimi", name: "execute", title: "call drivecat tool" }).kind, "dc_unknown");
  assert.deepEqual(classify({ provider: "kimi", name: "execute", title: "rm -rf /" }), { kind: "other" });
});

test("non-tool kinds are never DriveCat calls", () => {
  assert.deepEqual(classify({ name: "mcp__drivecat__list_dir", kind: "plan" }), { kind: "other" });
  assert.deepEqual(classify({ name: "AskUserQuestion", kind: "question" }), { kind: "other" });
});

test("bridge catalog: destructive from annotations (MCP defaults), confirm_action always", () => {
  const catalog = catalogFromBridge([
    { name: "list_dir", annotations: { readOnlyHint: true } },
    { name: "wipe", annotations: { readOnlyHint: false } },
    { name: "move_items", annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: "confirm_action", annotations: { destructiveHint: false } },
  ]);
  assert.deepEqual([...catalog.destructive].sort(), ["confirm_action", "wipe"]);
  assert.ok(catalog.names.has("recent_events"), "fallback names stay known");
  assert.equal(isDestructive(undefined), true);
  assert.equal(isDestructive({ readOnlyHint: true }), false);
  assert.deepEqual(classifyPermission(req({ name: "mcp__drivecat__wipe" }), "drivecat", catalog), {
    kind: "dc_destructive",
    tool: "wipe",
  });
});

test("decision table", () => {
  const safe: PermissionClass = { kind: "dc_safe", tool: "list_dir" };
  const destructive: PermissionClass = { kind: "dc_destructive", tool: "confirm_action" };
  const unknown: PermissionClass = { kind: "dc_unknown", reason: "?" };
  const other: PermissionClass = { kind: "other" };
  const table: Array<[PermissionClass, boolean, string]> = [
    [safe, false, "allow"],
    [safe, true, "allow"],
    [destructive, false, "ignore"],
    [destructive, true, "deny_now"],
    [unknown, false, "ignore"],
    [unknown, true, "deny_now"],
    [other, false, "ignore"],
    [other, true, "deny_after_timeout"],
  ];
  for (const [classification, wakeTurn, expected] of table) {
    assert.equal(decidePermission({ bound: true, enabled: true, wakeTurn, classification }), expected, `${classification.kind}/${wakeTurn}`);
    assert.equal(decidePermission({ bound: false, enabled: true, wakeTurn, classification }), "ignore");
    assert.equal(decidePermission({ bound: true, enabled: false, wakeTurn, classification }), "ignore");
  }
  assert.match(denyMessage(destructive, 300), /confirm_action.*已自动拒绝/);
  assert.match(denyMessage(other, 300), /约 5 分钟/);
});
