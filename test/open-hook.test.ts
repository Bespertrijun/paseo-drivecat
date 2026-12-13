import assert from "node:assert/strict";
import { tempDir } from "./fake-gateway";
import { test } from "node:test";
import { parseSettings } from "../shared/settings";
import { toRuntimeConfig } from "../server/config";
import { decideOpen, systemPrompt, type OpenRequestLike } from "../server/open-hook";
import { DriveCatRuntime } from "../server/runtime";

const BASE = "http://nas:9100/api/plugins/f0b216002557b0a1/v1";
const KEY = `dcb_${"k".repeat(43)}`;

function request(overrides: Partial<OpenRequestLike> & Record<string, unknown> = {}) {
  return {
    agentId: "agent-1",
    workspaceId: "ws",
    provider: "claude",
    cwd: "/tmp",
    reason: "resume" as const,
    purpose: "interactive" as const,
    title: null,
    background: false,
    labels: { drivecat: "assistant" },
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {} as Record<string, unknown>,
    ...overrides,
  };
}

const config = (values: Record<string, unknown> = {}) =>
  toRuntimeConfig(parseSettings({ bridgeUrl: BASE, apiKey: KEY, ...values }));

test("injects the exact MCP entry and the discipline prompt for the bound agent", () => {
  const original = request({ appendSystemPrompt: ["earlier"], mcpServers: { other: { type: "http", url: "x" } } });
  const decision = decideOpen(original, config(), undefined);
  assert.equal(decision.inject, true);
  if (!decision.inject) return;
  assert.deepEqual(decision.result.mcpServers, {
    other: { type: "http", url: "x" },
    drivecat: { type: "http", url: `${BASE}/mcp`, headers: { Authorization: `Bearer ${KEY}` } },
  });
  assert.deepEqual(decision.result.appendSystemPrompt, ["earlier", systemPrompt("drivecat")]);
  assert.match(systemPrompt("drivecat"), /confirm_action/);
  assert.match(systemPrompt("drivecat"), /\[DriveCat 事件提醒\]/);
  // Everything else is untouched, and the input was not mutated.
  assert.equal(decision.result.cwd, original.cwd);
  assert.equal(decision.result.tools, original.tools);
  assert.deepEqual(Object.keys(original.mcpServers), ["other"]);
  assert.deepEqual(original.appendSystemPrompt, ["earlier"]);
});

test("uses the configured server name", () => {
  const decision = decideOpen(request(), config({ mcpServerName: "dc_home" }), undefined);
  assert.ok(decision.inject && "dc_home" in decision.result.mcpServers);
});

test("skips: other agents, switch off, unconfigured, history, unsupported provider, name taken", () => {
  assert.deepEqual(decideOpen(request({ labels: {} }), config(), undefined), { inject: false, reason: "not_bound" });
  assert.deepEqual(decideOpen(request({ agentId: "x" }), config({ agentId: "agent-1" }), undefined), {
    inject: false,
    reason: "not_bound",
  });
  assert.deepEqual(decideOpen(request(), config({ injectMcp: false }), undefined), { inject: false, reason: "disabled" });
  assert.deepEqual(decideOpen(request(), toRuntimeConfig(parseSettings({})), undefined), {
    inject: false,
    reason: "not_configured",
  });
  assert.deepEqual(decideOpen(request({ purpose: "history" }), config(), undefined), { inject: false, reason: "history" });
  assert.deepEqual(decideOpen(request({ provider: "pi" }), config(), undefined), { inject: false, reason: "mcp_unsupported" });
  assert.deepEqual(decideOpen(request({ provider: "mock" }), config(), false), { inject: false, reason: "mcp_unsupported" });
  assert.equal(decideOpen(request({ provider: "kimi-acp" }), config(), true).inject, true, "observed capability counts");
  for (const provider of ["claude", "codex", "opencode"]) {
    assert.equal(decideOpen(request({ provider }), config(), undefined).inject, true, provider);
  }
  assert.deepEqual(decideOpen(request({ mcpServers: { drivecat: {} } }), config(), undefined), {
    inject: false,
    reason: "name_taken",
  });
});

function runtimeWithoutNetwork() {
  const calls: string[] = [];
  const runtime = new DriveCatRuntime({
    notifications: { send: async () => ({ status: "sent" }) },
    dataDir: tempDir("pdc-open-"),
    fetch: async (url) => {
      calls.push(String(url));
      throw new Error("network");
    },
    log: () => {},
    tickMs: 60_000,
  });
  return { runtime, calls };
}

test("runtime hook: other agents get undefined (= unchanged), bound agent gets the injection", async () => {
  const { runtime } = runtimeWithoutNetwork();
  runtime.applyValues({ bridgeUrl: BASE, apiKey: KEY, wakeOnEvents: false });
  assert.equal(await runtime.openBefore(request({ labels: {} })), undefined);
  assert.equal(await runtime.openBefore(request({ labels: { drivecat: "nope" } })), undefined);
  const injected = await runtime.openBefore(request());
  assert.ok(injected && "drivecat" in injected.mcpServers);
  await runtime.dispose();
});

test("runtime hook never throws and never touches the network", async () => {
  const { runtime, calls } = runtimeWithoutNetwork();
  runtime.applyValues({ bridgeUrl: BASE, apiKey: KEY, wakeOnEvents: false, injectMcp: true });
  const before = calls.length; // applyValues may fetch the tool list in the background; the hook must not.
  const bad: unknown[] = [
    null,
    undefined,
    42,
    {},
    { agentId: "agent-1" },
    { agentId: "agent-1", labels: null, mcpServers: null },
    Object.defineProperty({ agentId: "agent-1", provider: "claude", purpose: "interactive" }, "labels", {
      get() {
        throw new Error("boom");
      },
    }),
  ];
  for (const input of bad) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await runtime.openBefore(input as any);
    assert.ok(result === undefined || typeof result === "object");
  }
  await runtime.openBefore(request());
  assert.equal(calls.length, before);
  await runtime.dispose();
});

test("runtime hook waits briefly for the first settings read instead of skipping", async () => {
  const { runtime } = runtimeWithoutNetwork();
  const pending = runtime.openBefore(request());
  setTimeout(() => runtime.applyValues({ bridgeUrl: BASE, apiKey: KEY, wakeOnEvents: false }), 20);
  const result = await pending;
  assert.ok(result && "drivecat" in result.mcpServers);
  await runtime.dispose();
});
