# DriveCat — Paseo 插件

把一个 Paseo Agent 接到 DriveCat：

- **注入工具**：绑定的 Agent 打开时，自动加上 DriveCat「MCP 桥接」插件提供的 MCP 服务器（网盘状态、日志、任务、同步规则、文件整理等工具）和一段使用纪律。
- **事件唤醒**：DriveCat 出事（同步失败、授权过期……）时，等 Agent 空闲，发一条简短的中文摘要叫醒它去查、去处理。
- **权限兜底**：DriveCat 的普通工具自动放行；在插件发起的无人值守回合里，高风险的 `confirm_action` 一律拒绝，其他请求超时后拒绝。

前提：DriveCat 已安装并启用「MCP 桥接」插件，并在它的页面生成了一把访问密钥（`dcb_` 开头，只显示一次）。要用事件唤醒，这把密钥需要勾选「事件」权限。

## 安装

需要 Paseo 0.18.1 及以上。插件代码在守护进程里不经沙箱运行，安装时 Paseo 会提示信任。

命令行（推荐固定版本，升级时换成新的 tag）：

```sh
paseo plugin add git:Bespertrijun/paseo-drivecat --ref v0.1.0
```

不加 `--ref` 装的是 `main` 分支的最新代码。

也可以在 Paseo App 的「插件」页面点「安装插件」，来源填 `git:Bespertrijun/paseo-drivecat`。

如果报 `Plugins are globally disabled`，先打开插件总开关再重启守护进程：

```sh
paseo daemon config set pluginsEnabled true
paseo daemon restart
```

装好后在 Paseo 的设置里找到「DriveCat」页面填写设置。查看插件输出：`paseo plugin logs drivecat`。
以后升级用 `paseo plugin update drivecat`，它会先列出变更再让你确认。

### 开发 / 本地安装

改代码时可以直接装本地目录，Paseo 运行的就是这个目录里的源码：

```sh
git clone https://github.com/Bespertrijun/paseo-drivecat.git
cd paseo-drivecat
npm install                     # 只给类型检查和测试用，插件运行不需要
npx tsc --noEmit && npm test
paseo plugin install "$PWD"
```

改完后 `paseo plugin reload drivecat` 生效。已经从 git 装过的话，先 `paseo plugin remove drivecat` 再装本地目录（插件 ID 不能重复）。

## 设置

| 设置项 | 默认 | 说明 |
|---|---|---|
| DriveCat 地址 | 空 | DriveCat 的访问地址，例如 `http://nas:9100`（反代在子路径下也行，如 `https://example.com/drivecat`）。也可以直接粘贴桥接地址 `…/api/plugins/f0b216002557b0a1/v1`，或粘贴带 `/mcp` 的 MCP 地址，插件会自己换算。 |
| 访问密钥 | 空 | 桥接插件页面生成的 `dcb_…` 密钥。 |
| Agent ID | 空 | 填了就只认这个 Agent。 |
| Agent 标签 | `drivecat=assistant` | 没填 ID 时，按标签找 Agent（格式 `key=value`）。创建 Agent 时加上这个标签即可，例如 `paseo run --label drivecat=assistant …`。有多个时取最近活动的那个。 |
| MCP 服务器名 | `drivecat` | 注入给 Agent 的 MCP 服务器名。不能和 Agent 自己配置的 MCP 服务器重名，也不能叫 `paseo`，否则 Agent 打开会失败。 |
| 注入 MCP 服务器 | 开 | |
| 事件唤醒 | 开 | |
| 权限兜底 | 开 | |
| 合并等待（秒） | 15 | 第一条事件到达后等这么久，把期间的事件合成一条消息。 |
| 同类冷却（分钟） | 10 | 同一类事件唤醒过后，这段时间内不再单独唤醒（AI 相关的事件加倍）。 |
| 每小时最多唤醒 | 6 | 超过后只发系统通知，不再唤醒 Agent。 |
| 无人值守拒绝超时（秒） | 300 | 唤醒回合里非 DriveCat 的权限请求，等这么久没人处理就拒绝。 |

「测试连接」按钮会用填好的地址和密钥请求一次 `/ping`，显示密钥名、权限档，以及有没有开事件权限。
保存后，如果改动影响注入（地址、密钥、绑定、服务器名、注入开关），绑定的 Agent 会在**空闲时**自动重载一次以生效；正在工作的 Agent 不会被打断。

## 工作方式

### 注入（`agent.open.before`）

只对绑定的 Agent 生效，加上：

```json
{ "drivecat": { "type": "http", "url": "<BASE>/mcp", "headers": { "Authorization": "Bearer dcb_…" } } }
```

以及一段系统提示（先查后动、两步确认必须由用户点头、自动唤醒消息怎么处理、不要贴原始数据）。
其他 Agent 原样放行。这个钩子不联网、出任何错都原样放行，不会让 Agent 打不开。

Provider 必须支持 MCP 服务器，否则 Paseo 会拒绝打开 Agent。插件只给 Claude、Codex、OpenCode、Oh My Pi、Copilot
注入；其他 provider 只有在 Paseo 报告这个 Agent 支持 MCP 之后才注入（之后会在空闲时重载一次）。

### 事件唤醒

1. 插件长轮询 `GET <BASE>/events`（每次最多挂 25 秒），游标存在 `$PASEO_HOME/plugin-data/drivecat/state.json`，重启后接着读，不会漏也不会重复。第一次连接从「现在」开始，不补发历史。
2. 只有 `wake: true` 的事件会唤醒（批量任务里逐个文件的失败、上传 / 转存完成等只记录）。
3. **合并**：第一条事件到达后等「合并等待」秒，期间的事件合成一条；Agent 忙的时候继续往里合并，直到能发出去（最多列 20 条，其余计数）。
4. **冷却**：按「事件类型 + 同步规则 / 网盘 / 文件夹转存批次」区分，同一类在冷却期内不再单独唤醒，下次摘要里会注明省略了几条。AI 相关的事件（DriveCat 判断与 AI 最近 30 分钟内的操作有关）在摘要里标出来，冷却时间加倍，避免 Agent 自己触发的问题反复叫醒自己。
5. **熔断**：一小时内已唤醒「每小时最多唤醒」次后，新的一批不再发给 Agent，改发一条系统通知（15 分钟内最多一条）。
6. **空闲门**：只在 Agent 空闲（没有进行中的回合、没有待处理的权限请求、未归档）时发送。Paseo 收回了空闲 Agent 的进程也没关系，发送会把它恢复。Agent 忙时等它这一轮结束再发，不会打断用户的对话；万一用户恰好在检查和发送之间的一瞬间发了消息，摘要会并入用户这一轮（Claude / Codex / OpenCode 支持；其他 provider 由 Paseo 按打断处理）。
7. 摘要是一条以 `[DriveCat 事件提醒]` 开头的简短中文消息：事件编号、时间、类型、一句话说明，让 Agent 用 `recent_events` 自己查详情。不附原始数据。
8. 桥接报告 `gap`（有事件被淘汰）时摘要会写「有事件丢失，请查日志」；报告 `reset`（桥接插件重装、事件库清空）时会说明事件记录被重置过，并从新的位置继续。
9. 每条唤醒消息带固定的 messageId，发送失败重试时 Paseo 会去重，不会重复叫醒。

### 权限兜底

只管绑定的 Agent，不改 Agent 的模式（不会切到「全部放行」之类）。

| 请求 | 用户发起的回合 | 插件唤醒的回合（无人值守） |
|---|---|---|
| DriveCat 工具（非高风险） | 自动放行 | 自动放行 |
| `confirm_action` 等高风险工具 | 留给用户在对话框里决定 | 立即拒绝，并告诉 Agent 把待确认事项写进回复；发系统通知 |
| 认不出是哪个 DriveCat 工具 | 留给用户 | 立即拒绝 |
| 其他工具（Bash、改文件……） | 留给用户 | 等「无人值守拒绝超时」，仍没人处理就拒绝并通知 |

DriveCat 的删除、镜像同步等高风险操作本来就是两步的：第一次调用只生成确认单，真正执行要调用 `confirm_action`。
所以无人值守时不会执行任何高风险操作。哪些工具是高风险，以桥接 `GET /tools` 返回的注解（`destructiveHint`）为准，
`confirm_action` 无论如何都算。

「插件唤醒的回合」= 插件发出唤醒消息后 Agent 开始的那一轮；这一轮里用户插话（开始新的一轮）后就算用户的回合。

各 provider 的权限请求长这样，插件都认得：

- Claude：`mcp__drivecat__list_dir`
- OpenCode：`drivecat_list_dir`
- Codex：`CodexMcpElicitation`，服务器名在 `metadata.serverName`，工具名在说明文字 `Allow drivecat to run tool "list_dir"?` 里
- 其他（ACP 等）：名称或标题形如 `drivecat/list_dir`、`drivecat.list_dir`、`mcp__drivecat__list_dir`

## 排查

- **Agent 没有 DriveCat 工具**：看「DriveCat」设置页的状态卡片「MCP 注入」一行；确认绑定的是这个 Agent（ID 或标签）、provider 支持 MCP；改完设置后 Agent 空闲时会自动重载，也可以手动 `paseo agent reload <id>`。
- **Agent 打不开，提示 MCP 服务器重名**：把「MCP 服务器名」改成别的。
- **拉取事件失败 401**：密钥错了、被停用或删除；**403**：密钥没开「事件」权限，或者反代改了 `Origin` / `Host`；**404**：地址不对或桥接插件没启用。出现这三种错误时插件每 10 分钟才重试一次，并发一条系统通知（每小时最多一条）。
- **没被唤醒**：状态卡片「唤醒」一行会写原因（Agent 正在工作、有待处理的权限请求、找不到绑定的 Agent、一小时内唤醒次数已满……）。事件等了 30 分钟还发不出去会发系统通知。
- **刚重启守护进程后唤醒有延迟**：见下方「已知限制」第 1 条。
- 日志：`paseo plugin logs drivecat`（只记事件计数、唤醒、注入、错误，不记密钥）。

## 已知限制

1. Paseo 只在钩子和 RPC 调用时把自己的 API 交给插件。守护进程重启后，插件要等任意 Agent 有动静（打开、开始或结束一轮、权限请求）或打开本插件的设置页，才能发唤醒消息；在这之前事件照常拉取、排队，等待超过 30 分钟会发系统通知。
2. 「插件唤醒的回合」按时间认定：插件在 Agent 空闲时发送，紧接着开始的那一轮算唤醒回合（30 秒内）。如果用户恰好在同一瞬间发消息，那一轮可能被当成唤醒回合（后果只是其中的 `confirm_action` 被拒绝、其他请求超时后被拒绝）。
3. Codex 的 MCP 审批请求没有结构化的工具名，只能从 Codex 自己生成的说明文字里认；认不出时不会自动放行。
4. Paseo 给已收回进程的 Agent 报告的能力里「支持 MCP」总是 false，所以列表外的 provider 要等 Agent 真正跑起来一次后才会注入。
5. 设置页读写的是当前连接的那台主机（host 级设置）；连接多台主机时每台单独配置。
