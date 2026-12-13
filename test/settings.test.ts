import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, parseSettings, settingsSchema } from "../shared/settings";
import { endpointsFor, isBoundAgent, normalizeBase, parseAgentLabel, toRuntimeConfig } from "../server/config";

const BASE = "http://nas:9100/api/plugins/f0b216002557b0a1/v1";

test("defaults match the agreed values", () => {
  assert.deepEqual(DEFAULT_SETTINGS, {
    bridgeUrl: "",
    apiKey: "",
    agentId: "",
    agentLabel: "drivecat=assistant",
    mcpServerName: "drivecat",
    injectMcp: true,
    wakeOnEvents: true,
    permissionFallback: true,
    debounceSeconds: 15,
    cooldownMinutes: 10,
    maxWakesPerHour: 6,
    unattendedDenySeconds: 300,
  });
});

test("parseSettings keeps valid fields and falls back per field", () => {
  const parsed = parseSettings({ bridgeUrl: `  ${BASE}  `, apiKey: "dcb_x", mcpServerName: "bad name!", debounceSeconds: -3, maxWakesPerHour: 2 });
  assert.equal(parsed.bridgeUrl, BASE);
  assert.equal(parsed.apiKey, "dcb_x");
  assert.equal(parsed.mcpServerName, "drivecat");
  assert.equal(parsed.debounceSeconds, 15);
  assert.equal(parsed.maxWakesPerHour, 2);
  assert.deepEqual(parseSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings("garbage"), DEFAULT_SETTINGS);
});

test("schema rejects what the store must never hold", () => {
  assert.equal(settingsSchema.safeParse({ mcpServerName: "has space" }).success, false);
  assert.equal(settingsSchema.safeParse({ unattendedDenySeconds: 5 }).success, false);
  assert.equal(settingsSchema.safeParse({ cooldownMinutes: 1.5 }).success, false);
  assert.equal(settingsSchema.safeParse({}).success, true);
});

test("normalizeBase accepts the DriveCat address, BASE, or a pasted endpoint", () => {
  assert.equal(normalizeBase("http://nas:9100"), BASE);
  assert.equal(normalizeBase("http://nas:9100/"), BASE);
  assert.equal(normalizeBase("https://example.com/drivecat/"), "https://example.com/drivecat/api/plugins/f0b216002557b0a1/v1");
  assert.equal(normalizeBase(BASE), BASE);
  assert.equal(normalizeBase(`${BASE}/`), BASE);
  assert.equal(normalizeBase(`${BASE}/mcp`), BASE);
  assert.equal(normalizeBase(`${BASE}/events?after=3`), BASE);
  assert.equal(normalizeBase(""), null);
  assert.equal(normalizeBase("nas:9100"), null);
  assert.equal(normalizeBase("ftp://nas/x"), null);
  assert.equal(normalizeBase("http://user:pw@nas:9100"), null);
});

test("endpoints derive from BASE", () => {
  assert.deepEqual(endpointsFor(BASE), {
    base: BASE,
    mcp: `${BASE}/mcp`,
    ping: `${BASE}/ping`,
    tools: `${BASE}/tools`,
    events: `${BASE}/events`,
  });
});

test("agent label parsing", () => {
  assert.deepEqual(parseAgentLabel("drivecat=assistant"), { key: "drivecat", value: "assistant" });
  assert.deepEqual(parseAgentLabel(" a = b=c "), { key: "a", value: "b=c" });
  assert.equal(parseAgentLabel("noequals"), null);
  assert.equal(parseAgentLabel("=x"), null);
  assert.equal(parseAgentLabel("x="), null);
});

test("runtime config: configured needs address and key; binding prefers the id", () => {
  assert.equal(toRuntimeConfig(parseSettings({ bridgeUrl: BASE })).configured, false);
  const config = toRuntimeConfig(parseSettings({ bridgeUrl: "http://nas:9100", apiKey: "dcb_k" }));
  assert.equal(config.configured, true);
  assert.equal(config.endpoints?.mcp, `${BASE}/mcp`);

  assert.equal(isBoundAgent(config, "a1", { drivecat: "assistant" }), true);
  assert.equal(isBoundAgent(config, "a1", { drivecat: "other" }), false);
  assert.equal(isBoundAgent(config, "a1", null), false);

  const byId = toRuntimeConfig(parseSettings({ agentId: "a2" }));
  assert.equal(isBoundAgent(byId, "a2", {}), true);
  assert.equal(isBoundAgent(byId, "a1", { drivecat: "assistant" }), false, "the label is only a fallback");
});

test("RPC contracts load (Paseo rejects names outside ^[a-z][a-z0-9._-]*$)", async () => {
  const rpc = await import("../shared/rpc");
  for (const contract of [rpc.statusRpc, rpc.testConnectionRpc, rpc.statusSubscription]) {
    assert.match(contract.name, /^[a-z][a-z0-9._-]*$/);
  }
});
