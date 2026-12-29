# Lark CLI Inbound Bridge

[简体中文](README.zh-CN.md) · [Configuration examples](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/tree/main/examples)

An independent community plugin for Botmux. This project is unaffiliated with the official Botmux plugins. It reads selected Lark or Feishu conversations through an external `lark-cli` signed in as the owner. It can also add and remove user status reactions at the host's request.

The `imUserBridge` declares only `status`, `inbound` and `react`. It has no `send` capability. `/send` always returns HTTP 405. Configure Botmux's platform `send_as_user` separately for replies.

## Host compatibility

**Botmux v3.96.0 and earlier cannot install this plugin.** These versions require a `send` capability and endpoint. At the v0.2.0 release check on 2026-12-29, no stable Botmux release included support for inbound-only bridges.

**New in v0.2.0** ([PR #1](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/pull/1)) — The plugin reads active chats and recent threads directly to reduce polling latency. It follows the trigger prefixes in the host's `effectivePolicy`.

- **Installation, prefixed questions and faster polling** work with [Botmux #6731](https://github.com/deepcoldy/botmux/pull/6731) alone. Use a build containing merge commit [`44053459b18d`](https://github.com/deepcoldy/botmux/commit/44053459b18d7923a57f96c70bb18a17a25ceaf1) or wait for the first stable release that includes it.
- **Full prefix-free discovery and separate group and DM rules** require [Botmux #6777](https://github.com/deepcoldy/botmux/pull/6777), still open at the release check. Until it merges and ships, keep using prefixes. The host needs that change to sync `groupRequirePrefix` and `dmRequirePrefix` independently.

Earlier installation and loopback checks used development snapshot `66f5027e5085`. Its bridge protocol file matched `44053459b18d` byte for byte.

## Requirements and user permissions

The external Lark CLI is available on npm as [`@larksuite/cli`](https://www.npmjs.com/package/@larksuite/cli) ([source and installation guide](https://github.com/larksuite/cli), MIT). Run these commands as the OS user running the service.

```sh
npx @larksuite/cli@latest install
lark-cli config init
lark-cli auth login --recommend
```

To limit access, use `lark-cli auth login --scope "<scope>"` in place of the last command and choose the permissions you need from the table below. Check `lark-cli auth status --json` privately. The application and its app-scoped owner open ID must match the Botmux account. An open ID from another app cannot be reused.

We checked the commands, API schemas and user scopes against `@larksuite/cli` 1.0.101. The review baseline was 1.0.100 and npm's `latest` was 1.0.102 at the release check. No minimum CLI version has been established. Neither the public review nor CI tested end-to-end messaging or reaction writes with a signed-in Lark or Feishu account.

The plugin bundles no CLI, reads no CLI token files and has no runtime npm dependencies. It runs as ESM under the host's Node 22+ or Bun 1.5 runtime.

The service invokes `lark-cli api … --as user`. Request only the user scopes needed for enabled paths. Both group and direct-message reads require their respective scopes if both are enabled.

| OpenAPI method and path | Use | User scope |
| --- | --- | --- |
| `POST /open-apis/im/v1/chats/batch_query` | Verify chat type, external status and peer | `im:chat:read` |
| `GET /open-apis/im/v1/chats` | Optional activity probe with fallback to search | `im:chat:read` |
| `GET /open-apis/im/v1/messages` | Direct reads of eligible chats and threads | `im:message.group_msg:get_as_user` for groups, `im:message.p2p_msg:get_as_user` for DMs |
| `POST /open-apis/im/v1/messages/search` | Discovery modes only | `search:message` |
| `GET /open-apis/im/v1/messages/mget` | Fetch authoritative discovery results | The corresponding group or DM read scope above |
| `POST /open-apis/im/v1/messages/:message_id/reactions` | Optional status reaction | `im:message.reactions:write_only` |
| `DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id` | Remove a known owned reaction | `im:message.reactions:write_only` |

Check scope availability and user consent for your tenant. CLI login alone does not establish API access. The bridge does not request a message-send scope. Leave status reactions disabled in Botmux if the write scope is unavailable.

## Install and manage

Review the plugin and the host version before installing. Once the GitHub release is available, install the tagged asset with

```sh
botmux plugin install github:botmux-ai/botmux-plugin-lark-cli-inbound@v0.2.0
```

For local development, build the checkout first. From its parent directory, choose one installation mode.

```sh
(cd botmux-plugin-lark-cli-inbound && bun install --frozen-lockfile && bun run build)
botmux plugin install ./botmux-plugin-lark-cli-inbound
# Or link the build for development
botmux plugin install ./botmux-plugin-lark-cli-inbound --link
```

Edit `config.json` in the installed plugin home, normally `~/.botmux/plugins/lark-cli-inbound/config.json`. Start from an example below. Replace every synthetic ID and keep the file private. Store no passwords, secrets or tokens there. Then enable and check the service.

```sh
botmux plugin enable lark-cli-inbound
botmux plugin service start lark-cli-inbound
botmux plugin service status lark-cli-inbound
# Reload configuration after edits
botmux plugin service restart lark-cli-inbound
```

The service mode is `auto`. Select the inbound-only plugin for the matching account in Botmux and check allowed chats and set prefixes in the host. Keep one matching inbound reader ready. To target a specific bot, add `--bot <name-or-index>` to the enable command. Stop the service before reinstalling or removing it.

```sh
botmux plugin service stop lark-cli-inbound && botmux plugin uninstall lark-cli-inbound
```

## Configuration

| JSON field | Default | Meaning |
| --- | --- | --- |
| `expectedAppId` | Required | CLI and host app ID such as `cli_example_app` |
| `expectedOwnerOpenId` | Required | Owner in that app, e.g. `ou_example_owner` |
| `cliBin` | `"lark-cli"` | Command on PATH or absolute executable path. No arguments, empty values or control characters |
| `port` | `18972` | Fixed TCP port, integer 1–65535. Use a distinct port per service |
| `groupScope` | `"allowlist"` | Fixed groups or `"all_internal"` for internal group and topic discovery |
| `dmScope` | `"allowlist"` | Fixed DMs, `"owner_self_only"` or `"all_internal_human"` |
| `allowChatIds` | `[]` | Internal `oc_` chat IDs. At least one is required outside discovery |
| `excludeChatIds` | `[]` | Deny these chats even when otherwise included |
| `triggerPrefixes` | `[]` | Leave empty or omit to follow the host. Legacy tokens must have 1–32 characters with no whitespace or control characters |
| `allowOwnerPrefixedCommands` | `false` | Accept owner-authored prefixed questions in eligible groups and verified self DMs |
| `allowOwnerSelfChatId` | `""` | Pin one verified owner self DM for direct reads. Legacy `null` also disables the pin |
| `allowOwnerGroupDecisionCommands` | `false` | Accept strict owner text replies to group threads using `/ok`, `/reject` or `/cancel`. Discovery adds only a search for `/ok` |
| `ownerSendSignature` | `""` | Ignore messages containing this signature. Required for bare self chat |

`LARK_CLI_BIN` overrides `cliBin`. `LARK_CLI_INBOUND_PORT` overrides the port. `LARK_CLI_INBOUND_CONFIG` selects the config file ahead of the host's `api.config.path`. The runner falls back to `BOTMUX_PLUGIN_HOME/config.json`. Use an absolute path for the file override and set overrides in the host's service environment.

A missing file or invalid configuration leaves the loopback service running with `ready: false`, `authenticated: false` and reason `config_missing` or `config_invalid`. Poll and reaction requests return 503. There are no CLI calls, background reads or outbound requests in this state. A login change, expired token or identity mismatch also blocks reads.

### Choose the smallest scope

- [Allowlist](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/blob/main/examples/config.allowlist.example.json) reads only the named internal group and DM. Try a message such as `/ask status`. Direct self reads also require the self chat ID in the allowlist.
- [Self chat](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/blob/main/examples/config.self-chat.example.json) pins just one DM and enables owner questions. Its peer must be the owner. A message the owner sends to another person never qualifies.
- [All internal](https://github.com/botmux-ai/botmux-plugin-lark-cli-inbound/blob/main/examples/config.all-internal.example.json) explicitly enables both discovery modes. A guest in a discovered group must lead with a real mention of the owner. Internal human DMs require a verified user peer, matching sender and a nonempty question. Approval commands cannot be DM discovery prefixes.

In either discovery mode, `allowChatIds` must be empty or contain only the pinned self chat. It cannot add a second fixed reader. A self pin is optional for all-human search. Owner questions always require the owner opt-in. Forwarded or attached owner and discovered questions are ignored. The plugin never downloads attachments.

### Host policy

Every `effectivePolicy` needs `version: 1`, `groupScope`, `dmScope`, `allowChatIds`, `excludeChatIds` and `triggerPrefixes`. Missing or malformed fields, reserved approval words and unknown versions fail closed. Both sides must allow the chat and either can exclude it. Legacy local words are validated but only host words apply. Status advertises an empty local prefix list.

Optional `groupTriggerPrefixes` and `dmTriggerPrefixes` replace the shared list for their scene. Omission inherits the shared list. An explicit empty list or an explicit `false` in the corresponding `groupRequirePrefix` or `dmRequirePrefix` allows bare questions. With a nonempty list and no switch, a prefix is required. Older hosts may omit switches or enforce their own prefix checks during admission, card selection or reactions.

Bare group questions must start with a real mention of the owner. A DM must come from the verified human peer. Bare self chat also requires a pinned chat, `allowOwnerPrefixedCommands` and a nonempty `ownerSendSignature` matching the host to suppress echoes. The bare path rejects attachments, forwards and approval commands. Empty `query` searches always filter by chat type and a bounded time window, with `is_at_me` added for groups.

### Optional polling settings

Defaults assume another reader may share the account. Values other than `telemetry` must be integers within the listed range.

| Setting | Default | Range | Purpose |
| --- | --- | --- | --- |
| `minSearchSpacingMs` | `2500` | 1000–60000 | Minimum gap after search completes, ms |
| `maxSearchesPerMinute` | `12` | 1–60 | Starts per rolling minute, including pages and failures |
| `maxHotThreads` | `5` | 0–50 | Recent threads, zero disables |
| `hotThreadTtlMs` | `1800000` | 1000–86400000 | Lifetime after the last eligible message, ms |
| `hotThreadPageSize` | `15` | 1–50 | Latest messages per thread |
| `activeChatPageSize` | `25` | 1–100 | First page of chats ordered by activity |
| `maxActiveDirectChatsPerPoll` | `3` | 0–25 | Rising chats per poll, zero disables probing |
| `searchFallbackEveryNScans` | `3` | 1–10 | Scans per fallback turn during probing |
| `maxReadConcurrency` | `1` | 1–8 | Parallel chat, thread, metadata and message reads |
| `telemetry` | `false` | boolean | One redacted JSON line per poll on standard error |

## Trust model and delivery limits

- The service binds only to `127.0.0.1`. Botmux supplies the bearer and plugin ID. The bridge compares fixed-length digests of both headers in constant time. `GET /status` exposes readiness, `features.react` and a policy summary without chat or owner IDs.
- `POST /inbound/poll` accepts only the configured app’s `personal-substitute:<appId>` session. Botmux controls admission and replies.
- Identity checks, searches and reaction writes run exclusively. A refresh failure drains readers before an exclusive identity check and a serialized next API call. The CLI runs through `execFile` without a shell and with an environment allowlist. No bridge token or token override is forwarded. Protect the executable, config file and PATH as trusted inputs. The signed-in CLI manages its own credentials.
- Cold start uses `since="now"` to skip history. Acknowledge a batch with its returned cursor. A retry of the same unacknowledged batch under the same policy and limit preserves IDs. Cursors and duplicate suppression live in memory. Restart establishes a new baseline, so downtime can lose messages.
- The probe detects relative rank gains and rechecks chat attributes with a 30-second cache. Probe failures report a category and fall back to search. Invalid credentials stop the poll. Threads use newest-first order and local time checks. Fixed reads overlap by 5 seconds, active reads and search by 60 seconds. Search rounds outwards to whole UTC seconds, caps each query at 3 pages of 35 and checks original millisecond timestamps. It waits only the remaining gap. Throttling or timeout pauses search for 15, 30 then 60 seconds, or longer if requested by the server. Index lag, bursts and page limits can cause missed messages.
- `POST /react` accepts only `OnIt` and `DONE`. Botmux should supply a stable `turnKey` and preserve the returned `reactionId`. Removal checks ownership and never lists or bulk-deletes reactions. Only `OnIt` handles, target and ownership fields and timestamps are atomically stored in `owned-reactions.json` with mode `0600`. Message bodies and credentials stay out of this ledger. `DONE` deduplication is short-lived and in memory.
- On disconnect, the bridge attempts to undo an in-flight `OnIt` by handle. On restart, matching entries are checked and cleaned serially at least one second apart. Entries older than 24 hours expire locally. A lost handle or revoked access can leave a reaction visible. Writes have a six-second timeout and no automatic retry.

## Development and releases

Run `node support/benchmark.mjs` in a checkout with v0.1.0 history for the deterministic offline simulation. After building, use `bun support/botmux-wire.mjs <trusted-host-checkout>` in a loopback-only sandbox for the legacy host matrix. This executes local host code with a fake CLI, model and send transport.

Use Bun 1.5.0, Node 22 with npm, and tar. Tests use synthetic identities, temporary homes, isolated CLI executables and loopback services. No Lark login is needed.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun run validate
bun run test
bun run pack:release
```

The test script runs both `bun test` and `node --test`. The build replaces `dist/` and writes the reload stamp last. Only the runtime, package metadata, license and README files enter the archive. Examples are available in the repository. The tarball and its one-line SHA-512 SRI sidecar are written to `release-assets/`.

CI checks pushes to `main` and pull requests. A pushed `v*` tag must equal `v` plus the package version and point to an ancestor of `origin/main`. The release workflow repeats the checks and uploads the two assets to a GitHub Release. It does not publish to npm.

## License

[MIT](LICENSE) © 2026 dafeizhou
