# Lark CLI 入站桥接

[English](README.md) · [配置示例](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/tree/main/examples)

这是独立维护的 Botmux 社区插件，不属于 Botmux 官方插件。它通过已由本人登录的外部 `lark-cli` 读取指定的飞书或 Lark 会话，也可以按宿主请求，以本人身份添加和撤回状态表情。

`imUserBridge` 仅声明 `status`、`inbound` 和 `react`。插件不提供 `send` 能力，`/send` 固定返回 HTTP 405。需要回复时，请在 Botmux 平台单独配置 `send_as_user`。

## 宿主兼容性

**Botmux v3.96.0 及更早版本无法安装本插件。** 这些版本的安装器强制要求 `send` 能力和端点。2026-12-29 核查 v0.2.0 发版条件时，尚无支持纯入站桥接的 Botmux 正式稳定版。

**v0.2.0 新增功能**（[PR #1](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/pull/1)）包括直读活跃会话和近期话题以降低收件延迟，以及按宿主下发的 `effectivePolicy` 匹配触发词。

- **安装、带前缀提问和收件提速**只需要 [Botmux #6731](https://github.com/deepcoldy/botmux/pull/6731)。请使用包含合并提交 [`44053459b18d`](https://github.com/deepcoldy/botmux/commit/44053459b18d7923a57f96c70bb18a17a25ceaf1) 的宿主构建，或等待首个包含该提交的正式稳定版。
- **完整的免前缀发现和群聊、私聊独立触发策略**需要 [Botmux #6777](https://github.com/deepcoldy/botmux/pull/6777)。发版核查时该 PR 仍处于开放状态，尚未合并。合并并发布前请继续使用前缀。宿主需要这项改动才能分别同步 `groupRequirePrefix` 和 `dmRequirePrefix`。

此前的安装和回环测试使用开发快照 `66f5027e5085`，其桥接协议文件与 `44053459b18d` 逐字节一致。

## 运行条件与用户权限

外部飞书 CLI 通过 npm 公开分发，包名为 [`@larksuite/cli`](https://www.npmjs.com/package/@larksuite/cli)（[源码与官方安装说明](https://github.com/larksuite/cli)，MIT）。请用运行服务的系统用户执行以下命令。

```sh
npx @larksuite/cli@latest install
lark-cli config init
lark-cli auth login --recommend
```

如需最小授权，请将最后一条命令换成 `lark-cli auth login --scope "<scope>"`，按下表选择所需权限。在私密终端中使用 `lark-cli auth status --json` 检查登录状态。应用 ID 和该应用下的本人 open ID 必须与 Botmux 绑定一致，其他应用的 open ID 不能复用。

我们使用 `@larksuite/cli` 1.0.101 核对了命令、接口 Schema 和用户权限。复核基线为 1.0.100，发版核查时 npm 的 `latest` 为 1.0.102。最低可用版本尚未确定。公开复核和 CI 均未使用真实飞书或 Lark 账号登录后测试端到端消息收发或表情写入。

插件不捆绑 CLI，不读取 CLI 的令牌文件，运行时没有外部 npm 依赖。服务在宿主的 Node 22+ 或 Bun 1.5 运行时下以 ESM 方式执行。

服务通过 `lark-cli api … --as user` 调用以下接口。只申请已启用路径对应的用户权限。群聊和私聊均开启时，需要两类消息读取权限。

| OpenAPI 方法和路径 | 用途 | 用户权限 |
| --- | --- | --- |
| `POST /open-apis/im/v1/chats/batch_query` | 核验会话类型、外部标记和私聊对端 | `im:chat:read` |
| `GET /open-apis/im/v1/chats` | 探测活跃会话，缺少授权时退回搜索 | `im:chat:read` |
| `GET /open-apis/im/v1/messages` | 直读已授权会话和话题 | 群聊用 `im:message.group_msg:get_as_user`，私聊用 `im:message.p2p_msg:get_as_user` |
| `POST /open-apis/im/v1/messages/search` | 仅在发现模式下搜索 | `search:message` |
| `GET /open-apis/im/v1/messages/mget` | 获取搜索命中的权威原消息 | 上述对应的群聊或私聊读取权限 |
| `POST /open-apis/im/v1/messages/:message_id/reactions` | 可选的状态表情 | `im:message.reactions:write_only` |
| `DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id` | 按已确认归属的句柄撤回 | `im:message.reactions:write_only` |

请核对租户可用权限和用户实际授权。CLI 已登录不代表接口已获授权。插件不申请消息发送权限。未获表情写权限时，请在 Botmux 关闭状态表情。

## 安装与管理

安装前请检查插件内容和宿主版本。GitHub Release 可用后，可用以下命令安装指定版本。

```sh
botmux plugin install github:botmux-ai/botmux-plugin-lark-cli-inbound@v0.2.0
```

本地开发时，先构建源码，再从仓库的上一级目录选择一种安装方式。

```sh
(cd botmux-plugin-lark-cli-inbound && bun install --frozen-lockfile && bun run build)
botmux plugin install ./botmux-plugin-lark-cli-inbound
# 开发时也可链接构建目录
botmux plugin install ./botmux-plugin-lark-cli-inbound --link
```

编辑已安装插件目录下的 `config.json`，默认位置为 `~/.botmux/plugins/lark-cli-inbound/config.json`。从下方示例中选择一份配置，将所有合成 ID 替换为实际值，限制文件访问权限。请勿写入密码、密钥或令牌。配置完成后启用并检查服务。

```sh
botmux plugin enable lark-cli-inbound
botmux plugin service start lark-cli-inbound
botmux plugin service status lark-cli-inbound
# 修改配置后重新加载
botmux plugin service restart lark-cli-inbound
```

服务模式为 `auto`。请在 Botmux 中为相同账号选择独立纯入站插件，核对授权范围，在宿主设置触发前缀，并保持只有一个匹配的收件插件就绪。只对指定机器人启用时，可在启用命令后追加 `--bot <名称或索引>`。重新安装或卸载前先停止服务。

```sh
botmux plugin service stop lark-cli-inbound && botmux plugin uninstall lark-cli-inbound
```

## 配置

| JSON 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `expectedAppId` | 必填 | CLI 和宿主应用 ID，例如 `cli_example_app` |
| `expectedOwnerOpenId` | 必填 | 该应用下的本人 open ID，例如 `ou_example_owner` |
| `cliBin` | `"lark-cli"` | PATH 中的命令名或可执行文件绝对路径，不能附加参数，拒绝空值和控制字符 |
| `port` | `18972` | 固定 TCP 端口，取 1 至 65535 的整数。每个服务应使用不同端口 |
| `groupScope` | `"allowlist"` | 固定群白名单，或用 `"all_internal"` 发现内部群和话题群 |
| `dmScope` | `"allowlist"` | 固定私聊白名单、仅自聊 `"owner_self_only"` 或全部内部真人私聊 `"all_internal_human"` |
| `allowChatIds` | `[]` | 内部会话 `oc_` ID 列表，未开启发现模式时至少需要一个 |
| `excludeChatIds` | `[]` | 排除的会话优先于任何允许范围 |
| `triggerPrefixes` | `[]` | 推荐留空或省略，跟随宿主。旧词表每项 1 至 32 个字符，不含空白或控制字符 |
| `allowOwnerPrefixedCommands` | `false` | 接受本人在范围内的群聊和已核验自聊中发出的带前缀问题 |
| `allowOwnerSelfChatId` | `""` | 指定一个经核验的本人自聊供直读。兼容旧值 `null`，同样关闭固定直读 |
| `allowOwnerGroupDecisionCommands` | `false` | 接受本人在群话题下严格匹配的纯文本审批回复 `/ok`、`/reject` 或 `/cancel`。发现模式仅额外搜索 `/ok` |
| `ownerSendSignature` | `""` | 忽略含有署名的消息。无前缀自聊须设置非空值 |

`LARK_CLI_BIN` 优先于 `cliBin`，`LARK_CLI_INBOUND_PORT` 优先于配置端口。读取配置文件时，`LARK_CLI_INBOUND_CONFIG` 优先于宿主提供的 `api.config.path`，服务进程兜底使用 `BOTMUX_PLUGIN_HOME/config.json`。建议使用绝对路径，在宿主服务环境中设置这些变量。

缺少配置文件或配置无效时，回环服务仍正常监听，状态返回 `ready: false`、`authenticated: false`，原因为 `config_missing` 或 `config_invalid`。轮询和表情请求返回 503。此时没有 CLI 调用、后台轮询或对外请求。登录账号变化、令牌失效或身份不匹配也会阻止收件。

### 选择最小范围

- [白名单](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/blob/main/examples/config.allowlist.example.json) 只读指定的内部群和私聊，可用 `/ask 状态` 触发。若需直读本人自聊，自聊 ID 也必须在白名单中。
- [仅本人自聊](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/blob/main/examples/config.self-chat.example.json) 仅指定一个私聊并允许本人发起提问。对端必须是本人。本人发给他人的私聊不会触发。
- [全部内部会话](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/blob/main/examples/config.all-internal.example.json) 显式开启两种发现模式。在发现的群聊里，其他成员须以真实的本人提及开头。内部真人私聊需核验用户对端，发送者必须与对端匹配，问题不能为空。审批命令不能作为私聊搜索前缀。

开启任一发现模式时，`allowChatIds` 只能留空或仅含指定的自聊 ID，不能额外增加其他固定收件范围。全部内部真人私聊搜索可不指定自聊 ID。本人提问始终需要显式开启。本人问题和搜索发现的问题会过滤转发及带附件的消息。插件不会下载附件。

### 宿主策略

`effectivePolicy` 必须提供 `version: 1`、`groupScope`、`dmScope`、`allowChatIds`、`excludeChatIds` 和 `triggerPrefixes`。缺失、类型非法、含审批命令或版本错误时拒绝收件。双方范围取交集，任一侧排除都生效。插件旧触发词仅做格式校验，状态摘要返回空词表，改词只需改宿主。

可选的 `groupTriggerPrefixes` 和 `dmTriggerPrefixes` 分别覆盖对应场景的词表，省略时使用公共词表。场景词表明确为空，或对应布尔字段 `groupRequirePrefix`、`dmRequirePrefix` 明确为 `false` 时，允许无前缀提问。开关未传且词表非空时仍要求前缀。旧宿主可能不下发开关，或在准入、卡片和表情环节再次要求前缀。

无前缀的群提问须以真实的本人提及开头。私聊只收已核验真人对端的入站消息。本人无前缀自聊还需固定自聊 ID、开启 `allowOwnerPrefixedCommands`，并将 `ownerSendSignature` 配成与宿主一致的非空署名以过滤回显。无前缀路径拒绝附件、转发和审批命令。搜索显式传空 `query`，限定场景和时间窗口，群聊还限定 `is_at_me`。

### 可选轮询设置

默认值适用于同一账号还有其他读取进程的场景。除 `telemetry` 外均为整数，超出范围会拒绝启动收件。

| 字段 | 默认值 | 范围 | 用途 |
| --- | --- | --- | --- |
| `minSearchSpacingMs` | `2500` | 1000–60000 | 搜索结束后的最短间隔，毫秒 |
| `maxSearchesPerMinute` | `12` | 1–60 | 滚动一分钟搜索次数，含翻页和失败 |
| `maxHotThreads` | `5` | 0–50 | 近期已核验话题数，0 关闭 |
| `hotThreadTtlMs` | `1800000` | 1000–86400000 | 最近一次合格消息后的有效期，毫秒 |
| `hotThreadPageSize` | `15` | 1–50 | 每个话题直读的最新消息数 |
| `activeChatPageSize` | `25` | 1–100 | 按活跃度排序的会话首页大小 |
| `maxActiveDirectChatsPerPoll` | `3` | 0–25 | 每次长轮询最多直读的活跃会话数，0 关闭探测 |
| `searchFallbackEveryNScans` | `3` | 1–10 | 探测开启时每隔几次扫描轮转一次搜索 |
| `maxReadConcurrency` | `1` | 1–8 | 会话、话题、元数据和原消息读取的并发上限 |
| `telemetry` | `false` | 布尔值 | 每次轮询向标准错误输出一行脱敏 JSON |

## 安全模型与投递限制

- 服务只监听 `127.0.0.1`。Botmux 注入 Bearer 令牌和插件 ID，插件对两个请求头的定长摘要做恒定时间比较。`GET /status` 返回就绪状态、`features.react` 和不含会话或本人 ID 的策略摘要。
- `POST /inbound/poll` 只接受配置应用对应的 `personal-substitute:<appId>` 会话。最终准入与回复由 Botmux 控制。
- 身份核验、搜索和表情写入独占执行。发生凭据刷新错误后，先等待读取结束，再独占核验身份，并串行执行下次 API 调用。CLI 通过 `execFile` 直接执行，关闭 shell，仅传递白名单环境变量。桥接令牌和令牌覆盖变量不会下传。请保护可执行文件、配置和 PATH。登录凭据由 CLI 管理。
- 冷启动使用 `since="now"` 跳过历史。用返回的游标确认一批消息。同一策略和条数限制下重读未确认批次，消息 ID 保持稳定。游标和去重状态保存在内存中，重启会重新建立基线，停机期间的消息可能漏收。
- 活跃会话按相对位次上升判断，再核验会话属性，缓存 30 秒。探测失败会报告错误类别并退回搜索，身份失效会中止轮询。话题直读按创建时间倒序，只在本地检查时间。固定直读回看 5 秒，活跃直读和搜索回看 60 秒。搜索按 UTC 整秒向外取整，最多 3 页，每页 35 条，按原消息毫秒时间复核。搜索只补足剩余间隔，限流或超时后暂停 15、30、60 秒，服务端要求更长时遵守其要求。索引延迟、突发流量和分页上限可能造成漏读。
- `POST /react` 只接受 `OnIt` 和 `DONE`。Botmux 应传入稳定的 `turnKey` 并保留返回的 `reactionId`。撤回时核验归属，绝不枚举或批量删除表情。仅将 `OnIt` 句柄、定位和归属字段以及创建时间以 `0600` 权限原子写入 `owned-reactions.json`，不含正文或凭据。`DONE` 仅在内存中短期去重。
- 客户端断开时，插件尝试按句柄撤回正在添加的 `OnIt`。重启后以至少一秒的间隔串行核验和清理归属匹配的记录。超过 24 小时的记录只在本地淘汰。句柄丢失或权限被撤销时，表情可能保留。写入超时为 6 秒，不自动重试。

## 开发与发布

在含 v0.1.0 历史的本地仓库用 `node support/benchmark.mjs` 复跑离线模拟。构建后可在仅回环联网的隔离环境执行 `bun support/botmux-wire.mjs <可信宿主源码目录>` 核查旧版宿主接线。该脚本执行本地宿主代码，使用假 CLI、模拟模型和模拟发送。

请使用 Bun 1.5.0、带 npm 的 Node 22 和 tar。测试使用合成身份、临时用户目录、隔离的假 CLI 和回环服务，无需登录飞书。

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun run validate
bun run test
bun run pack:release
```

测试脚本运行 `bun test` 和 `node --test`。构建会替换 `dist/`，最后写入重载标记。归档仅包含运行单元、包元数据、许可和 README 文档。配置示例在仓库中提供。归档和单行 SHA-512 SRI 校验文件输出到 `release-assets/`。

CI 检查推送到 `main` 的提交和拉取请求。推送的 `v*` 标签必须等于 `v` 加包版本，且标签指向的提交必须是 `origin/main` 的祖先。发布工作流重新检查并将两份资产上传到 GitHub Release，不发布到 npm。

## 许可

[MIT](LICENSE) © 2026 dafeizhou
