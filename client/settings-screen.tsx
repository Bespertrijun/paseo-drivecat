import { useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { statusSubscription, testConnectionRpc, type DriveCatStatus } from "../shared/rpc";
import { settingsDefinition, settingsSchema, type DriveCatSettings } from "../shared/settings";

type NumberField = "debounceSeconds" | "cooldownMinutes" | "maxWakesPerHour" | "unattendedDenySeconds";

const NUMBER_FIELDS: Array<{ field: NumberField; label: string; hint: string }> = [
  { field: "debounceSeconds", label: "合并等待（秒）", hint: "第一条事件到达后等这么久，把期间的事件合成一条消息" },
  { field: "cooldownMinutes", label: "同类冷却（分钟）", hint: "同一类事件（同一规则 / 网盘）唤醒后，这段时间内不再单独唤醒；AI 相关事件加倍" },
  { field: "maxWakesPerHour", label: "每小时最多唤醒", hint: "超过后只发系统通知，不再唤醒 Agent" },
  { field: "unattendedDenySeconds", label: "无人值守拒绝超时（秒）", hint: "唤醒回合里非 DriveCat 的权限请求，等这么久没人处理就拒绝" },
];

function StatusCard({ status }: { status: DriveCatStatus | null }) {
  if (!status) {
    return (
      <SettingsCard>
        <SettingsRow label="状态" hint="读取中…" />
      </SettingsCard>
    );
  }
  const bound = status.boundAgentId ? `${status.boundAgentId}（按${status.boundBy === "id" ? " ID" : "标签"}）` : "未找到";
  return (
    <SettingsCard>
      <SettingsRow label="连接" hint={status.configured ? `事件拉取：${status.poller.state}` : "未配置"} error={status.poller.lastError} />
      <SettingsRow label="绑定的 Agent" hint={bound} />
      <SettingsRow
        label="唤醒"
        hint={`待发事件 ${status.wake.pendingEvents} 条；近一小时唤醒 ${status.wake.wakesLastHour} 次${status.wake.lastWakeAt ? `；上次 ${new Date(status.wake.lastWakeAt).toLocaleString()}` : ""}`}
        error={status.wake.lastSkip}
      />
      <SettingsRow
        label="MCP 注入"
        hint={status.mcp.lastInjectedAt ? `上次注入 ${new Date(status.mcp.lastInjectedAt).toLocaleString()}` : "本次运行还没注入过（Agent 下次打开或重载时注入）"}
        error={status.mcp.lastSkip}
      />
      {status.paseoReady ? null : <SettingsRow label="提示" hint="插件还没拿到 Paseo 接口，唤醒要等任意 Agent 有动静后才能发出" />}
    </SettingsCard>
  );
}

function Editor({ values, revision, save, saving, saveError }: {
  values: DriveCatSettings;
  revision: string;
  save(values: DriveCatSettings, revision: string): Promise<boolean>;
  saving: boolean;
  saveError: string | null;
}) {
  const toast = useToast();
  const testConnection = useRpc(testConnectionRpc);
  const [draft, setDraft] = useState<DriveCatSettings>(values);
  const [numbers, setNumbers] = useState<Record<NumberField, string>>(() => ({
    debounceSeconds: String(values.debounceSeconds),
    cooldownMinutes: String(values.cooldownMinutes),
    maxWakesPerHour: String(values.maxWakesPerHour),
    unattendedDenySeconds: String(values.unattendedDenySeconds),
  }));
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const set = <Key extends keyof DriveCatSettings>(key: Key, value: DriveCatSettings[Key]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const onSave = async () => {
    const candidate: Record<string, unknown> = { ...draft };
    for (const { field } of NUMBER_FIELDS) candidate[field] = Number(numbers[field].trim());
    const parsed = settingsSchema.safeParse(candidate);
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("；"));
      return;
    }
    setError(null);
    if (await save(parsed.data, revision)) toast.show("已保存", { variant: "success" });
  };

  const onTest = async () => {
    setTestResult({ ok: true, message: "测试中…" });
    try {
      setTestResult(await testConnection({ bridgeUrl: draft.bridgeUrl, apiKey: draft.apiKey }));
    } catch (failure) {
      setTestResult({ ok: false, message: String(failure) });
    }
  };

  return (
    <>
      <SettingsSection title="连接 DriveCat">
        <SettingsCard>
          <SettingsInput
            label="DriveCat 地址"
            hint="例如 http://nas:9100；也可以粘贴完整的桥接地址 …/api/plugins/f0b216002557b0a1/v1"
            initialValue={values.bridgeUrl}
            placeholder="http://nas:9100"
            onChangeText={(text) => set("bridgeUrl", text)}
          />
          <SettingsInput
            label="访问密钥"
            hint="在 DriveCat「MCP 桥接」插件页生成，dcb_ 开头，只显示一次"
            initialValue={values.apiKey}
            placeholder="dcb_…"
            secureTextEntry
            onChangeText={(text) => set("apiKey", text)}
          />
          <SettingsAction
            label="测试连接"
            hint={testResult?.message}
            error={testResult && !testResult.ok ? testResult.message : null}
            actionLabel="测试"
            onPress={() => void onTest()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="绑定的 Agent">
        <SettingsCard>
          <SettingsInput
            label="Agent ID"
            hint="填了就只认这个 Agent"
            initialValue={values.agentId}
            onChangeText={(text) => set("agentId", text)}
          />
          <SettingsInput
            label="Agent 标签"
            hint="没填 ID 时按标签找 Agent，格式 key=value（创建 Agent 时加上这个标签）"
            initialValue={values.agentLabel}
            placeholder="drivecat=assistant"
            onChangeText={(text) => set("agentLabel", text)}
          />
          <SettingsInput
            label="MCP 服务器名"
            hint="注入到 Agent 的 MCP 服务器名，不能和 Agent 已有的重名"
            initialValue={values.mcpServerName}
            placeholder="drivecat"
            onChangeText={(text) => set("mcpServerName", text)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="功能">
        <SettingsCard>
          <SettingsSwitch
            label="注入 MCP 服务器"
            hint="绑定的 Agent 打开时加上 DriveCat 工具和使用纪律"
            value={draft.injectMcp}
            onValueChange={(value) => set("injectMcp", value)}
          />
          <SettingsSwitch
            label="事件唤醒"
            hint="DriveCat 出事时，在 Agent 空闲时发一条摘要唤醒它"
            value={draft.wakeOnEvents}
            onValueChange={(value) => set("wakeOnEvents", value)}
          />
          <SettingsSwitch
            label="权限兜底"
            hint="自动放行 DriveCat 的非高风险工具；无人值守时拒绝 confirm_action 和超时的其他请求"
            value={draft.permissionFallback}
            onValueChange={(value) => set("permissionFallback", value)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="唤醒节流">
        <SettingsCard>
          {NUMBER_FIELDS.map(({ field, label, hint }) => (
            <SettingsInput
              key={field}
              label={label}
              hint={hint}
              initialValue={numbers[field]}
              onChangeText={(text) => setNumbers((current) => ({ ...current, [field]: text }))}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsCard>
        <SettingsAction
          label="保存设置"
          hint="保存后，绑定的 Agent 空闲时会自动重载以应用新的 MCP 设置"
          error={error ?? saveError}
          actionLabel={saving ? "保存中…" : "保存"}
          disabled={saving}
          onPress={() => void onSave()}
        />
      </SettingsCard>
    </>
  );
}

export function SettingsScreen() {
  const settings = useSettings(settingsDefinition);
  const [status, setStatus] = useState<DriveCatStatus | null>(null);
  useSubscription(statusSubscription, {}, setStatus);
  const [revision, setRevision] = useState<string | null>(null);
  useEffect(() => {
    if (settings.status === "ready" || settings.status === "invalid") setRevision(settings.revision);
  }, [settings]);

  return (
    <>
      <SettingsSection title="状态">
        <StatusCard status={status} />
      </SettingsSection>
      {settings.status === "loading" ? <Text>读取设置中…</Text> : null}
      {settings.status === "error" ? <Text>读取设置失败：{settings.error}</Text> : null}
      {settings.status === "invalid" ? (
        <SettingsCard>
          <SettingsAction
            label="设置文件无效"
            hint={settings.error}
            actionLabel="恢复默认"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      ) : null}
      {settings.status === "ready" ? (
        <Editor
          key={revision ?? settings.revision}
          values={settings.values}
          revision={settings.revision}
          save={settings.save}
          saving={settings.saving}
          saveError={settings.saveError}
        />
      ) : null}
    </>
  );
}
