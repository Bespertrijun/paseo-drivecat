import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Name of the MCP server the plugin adds to the bound agent. Same rule for server and client. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

export const DEFAULT_AGENT_LABEL = "drivecat=assistant";

export const settingsSchema = z.object({
  /** DriveCat address (http://nas:9100) or the bridge BASE (.../api/plugins/f0b216002557b0a1/v1). */
  bridgeUrl: z.string().trim().max(500).default(""),
  /** Bridge key, dcb_... */
  apiKey: z.string().trim().max(200).default(""),
  /** Bound agent id. Takes precedence over the label when set. */
  agentId: z.string().trim().max(200).default(""),
  /** Fallback when no id is set: the agent carrying this label (key=value). */
  agentLabel: z.string().trim().max(200).default(DEFAULT_AGENT_LABEL),
  mcpServerName: z
    .string()
    .trim()
    .regex(MCP_SERVER_NAME_PATTERN, "只能用字母、数字、- 和 _，最多 40 个字符")
    .default("drivecat"),
  injectMcp: z.boolean().default(true),
  wakeOnEvents: z.boolean().default(true),
  permissionFallback: z.boolean().default(true),
  debounceSeconds: z.number().int().min(0).max(600).default(15),
  cooldownMinutes: z.number().int().min(0).max(1440).default(10),
  maxWakesPerHour: z.number().int().min(0).max(60).default(6),
  unattendedDenySeconds: z.number().int().min(10).max(3600).default(300),
});

export type DriveCatSettings = z.output<typeof settingsSchema>;

export const settingsDefinition = defineSettings({
  id: "main",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});

export const DEFAULT_SETTINGS: DriveCatSettings = settingsSchema.parse({});

/** Parses stored or partial values; anything invalid falls back to the defaults field by field. */
export function parseSettings(values: unknown): DriveCatSettings {
  const full = settingsSchema.safeParse(values ?? {});
  if (full.success) return full.data;
  const source = values && typeof values === "object" ? (values as Record<string, unknown>) : {};
  const result: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [key, field] of Object.entries(settingsSchema.shape)) {
    const parsed = (field as z.ZodType).safeParse(source[key]);
    if (parsed.success) result[key] = parsed.data;
  }
  return result as DriveCatSettings;
}
