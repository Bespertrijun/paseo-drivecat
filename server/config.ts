import type { DriveCatSettings } from "../shared/settings";

export interface BridgeEndpoints {
  base: string;
  mcp: string;
  ping: string;
  tools: string;
  events: string;
}

export interface AgentLabel {
  key: string;
  value: string;
}

/** Settings plus everything derived from them, computed once per settings revision. */
export interface RuntimeConfig extends DriveCatSettings {
  endpoints: BridgeEndpoints | null;
  label: AgentLabel | null;
  /** Bridge address and key are both present. */
  configured: boolean;
}

const TRAILING_ENDPOINT = /\/(mcp|ping|tools|events)$/;

/** The bridge plugin's id on DriveCat (PROTOCOL.md); fixed, derived from its name. */
export const BRIDGE_PLUGIN_ID = "f0b216002557b0a1";
export const BRIDGE_PATH = `/api/plugins/${BRIDGE_PLUGIN_ID}/v1`;

/**
 * Turns what the user pasted into BASE. Accepts the DriveCat address (`http://nas:9100`, also
 * under a sub-path), BASE itself, or BASE with a trailing endpoint (people paste the MCP URL);
 * drops query, hash and trailing slashes. Returns null when unusable.
 */
export function normalizeBase(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname.includes("/api/plugins/")) pathname = pathname.replace(TRAILING_ENDPOINT, "");
  else pathname = `${pathname}${BRIDGE_PATH}`;
  return `${url.origin}${pathname}`;
}

export function endpointsFor(base: string): BridgeEndpoints {
  return {
    base,
    mcp: `${base}/mcp`,
    ping: `${base}/ping`,
    tools: `${base}/tools`,
    events: `${base}/events`,
  };
}

/** "drivecat=assistant" -> { key: "drivecat", value: "assistant" }. */
export function parseAgentLabel(raw: string): AgentLabel | null {
  const text = raw.trim();
  const at = text.indexOf("=");
  if (at <= 0) return null;
  const key = text.slice(0, at).trim();
  const value = text.slice(at + 1).trim();
  if (!key || !value) return null;
  return { key, value };
}

export function toRuntimeConfig(settings: DriveCatSettings): RuntimeConfig {
  const base = normalizeBase(settings.bridgeUrl);
  return {
    ...settings,
    endpoints: base ? endpointsFor(base) : null,
    label: parseAgentLabel(settings.agentLabel),
    configured: base !== null && settings.apiKey.length > 0,
  };
}

export function authorizationHeader(apiKey: string): string {
  return `Bearer ${apiKey}`;
}

/** Whether an agent is the bound one. The id wins when set; the label is only the fallback. */
export function isBoundAgent(
  config: Pick<RuntimeConfig, "agentId" | "label">,
  agentId: string,
  labels?: Readonly<Record<string, string>> | null,
): boolean {
  if (config.agentId) return agentId === config.agentId;
  if (!config.label || !labels) return false;
  return labels[config.label.key] === config.label.value;
}
