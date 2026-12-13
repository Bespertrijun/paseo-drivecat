import type { WakeBatch } from "./wake-policy";

export const DIGEST_HEADER = "[DriveCat 事件提醒]";
const MAX_LINES = 8;
const MAX_SUMMARY = 100;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** "12-12 16:00" in the given time zone (the daemon's own when omitted). */
export function formatEventTime(ts: string, timeZone?: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const parts = new Intl.DateTimeFormat("en-GB", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "??";
  return `${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/**
 * Same batch, same id: the daemon drops a repeated messageId, so a retried send cannot wake twice.
 * The batch's opening time is part of it because event ids are not unique forever: after a
 * bridge reset or a switch to another DriveCat they start again, and a reused id would be
 * dropped as a duplicate.
 */
export function digestMessageId(batch: WakeBatch): string {
  const ids = batch.events.map((event) => event.id);
  const opened = Math.max(0, Math.floor(batch.openedAt)).toString(36);
  if (ids.length === 0) return `drivecat-wake-gap-${opened}`;
  const flag = batch.reset ? "-reset" : batch.gap ? "-gap" : "";
  return `drivecat-wake-${Math.min(...ids)}-${Math.max(...ids)}${flag}-${opened}`;
}

/**
 * The wake message. Short, Chinese, ids + one-line summaries + times only; the agent reads the
 * details itself with recent_events.
 */
export function buildDigest(
  batch: WakeBatch,
  serverName: string,
  options: { timeZone?: string } = {},
): { text: string; messageId: string } {
  const total = batch.events.length + batch.overflow;
  const lines: string[] = [];
  lines.push(`${DIGEST_HEADER} 这是 DriveCat 插件自动发来的消息（无人值守，用户可能不在）。`);
  if (total > 0) {
    lines.push(`DriveCat 有 ${total} 条需要关注的新事件：`);
    for (const event of batch.events.slice(0, MAX_LINES)) {
      const ai = event.ai_related ? `［AI 相关${event.ai_note ? `：${clip(event.ai_note, 40)}` : ""}］` : "";
      const ref = event.stale ? "（重装前的事件，已无法查询）" : `#${event.id} `;
      lines.push(`- ${ref}${formatEventTime(event.ts, options.timeZone)} [${event.kind}] ${clip(event.summary || event.name, MAX_SUMMARY)}${ai}`);
    }
    const hidden = total - Math.min(batch.events.length, MAX_LINES);
    if (hidden > 0) lines.push(`- ……另有 ${hidden} 条`);
  }
  if (batch.reset) lines.push("⚠ DriveCat 的事件记录被重置过（桥接插件可能重装了），中间可能有缺口，请查日志（query_logs）。");
  else if (batch.gap) lines.push("⚠ 有事件丢失，请查日志（query_logs）。");
  if (batch.suppressed > 0) lines.push(`上次提醒以来另有 ${batch.suppressed} 条同类事件因冷却没有单独提醒。`);
  if (batch.events.some((event) => event.ai_related)) {
    lines.push("标了「AI 相关」的事件和你最近做过的操作有关，先确认是不是自己的操作造成的，别重复同样的操作。");
  }
  lines.push(
    `请先用 \`${serverName}\` 的 recent_events 查看详情再处理；能安全处理的可以处理，需要 confirm_action 的只列出来留给用户。` +
      "最后用几句话总结，不要贴原始数据。",
  );
  return { text: lines.join("\n"), messageId: digestMessageId(batch) };
}
