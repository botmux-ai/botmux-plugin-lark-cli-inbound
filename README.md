# Lark CLI Inbound Bridge

[简体中文](README.zh-CN.md) · [Configuration examples](https://github.com/dafeizhou/botmux-plugin-lark-cli-inbound/tree/main/examples)

An independent community plugin for Botmux. This project is unaffiliated with the official Botmux plugins. It reads selected Lark or Feishu conversations through an external `lark-cli` signed in as the owner. It can also add and remove user status reactions at the host's request.

The `imUserBridge` declares only `status`, `inbound` and `react`. It has no message-sending capability. `/send` always returns HTTP 405. Configure Botmux's platform `send_as_user` separately for replies.

## Host compatibility

**Botmux v3.96.0 and earlier cannot install this plugin.** At the 2026-12-29 compatibility check, v3.96.0 was the latest stable release. Its scanner requires both the `send` capability and endpoint. Its core also lacks `effectivePolicy`, `ownerSelfChat`, `p2pPeer`, `turnKey` and `reactionId`.

[Botmux PR #6731](https://github.com/deepcoldy/botmux/pull/6731) added inbound-only bridges on the main development branch in commit [`44053459b18d7923a57f96c70bb18a17a25ceaf1`](https://github.com/deepcoldy/botmux/commit/44053459b18d7923a57f96c70bb18a17a25ceaf1). The installer and loopback tests used `66f5027e5085`, a development snapshot. Its bridge protocol file was verified byte-for-byte against `44053459b18d`. Until the first stable release containing that merge, use a host build that includes the merge. No minimum stable version has been assigned.

## Requirements and user permissions

Install and sign in to the external Lark CLI as the OS user running the service. Check `lark-cli auth status --json` privately. The application and its app-scoped owner open ID must match the Botmux account. An open ID from another app cannot be reused. The plugin bundles no CLI, reads no CLI token files and has no runtime npm dependencies. It runs as ESM under the host's Node 22+ or Bun 1.5 runtime.

The service invokes `lark-cli api … --as user`. Request only the user scopes needed for enabled paths. Both group and direct-message reads require their respective scopes if both are enabled.

| OpenAPI method and path | Use | User scope |
| --- | --- | --- |
| `POST /open-apis/im/v1/chats/batch_query` | Verify chat type, external status and peer | `im:chat:read` |
| `GET /open-apis/im/v1/messages` | Direct reads of allowlisted or pinned chats | `im:message.group_msg:get_as_user` for groups, `im:message.p2p_msg:get_as_user` for DMs |
| `POST /open-apis/im/v1/messages/search` | Discovery modes only | `search:message` |
| `GET /open-apis/im/v1/messages/mget` | Fetch authoritative discovery results | The corresponding group or DM read scope above |
| `POST /open-apis/im/v1/messages/:message_id/reactions` | Optional status reaction | `im:message.reactions:write_only` |
| `DELETE /open-apis/im/v1/messages/:message_id/reactions/:reaction_id` | Remove a known owned reaction | `im:message.reactions:write_only` |

Check scope availability and user consent for your tenant. CLI login alone does not establish API access. The bridge does not request a message-send scope. Leave status reactions disabled in Botmux if the write scope is unavailable.

## Install and manage

Review the plugin and the host version before installing. Once the GitHub release is available, install the tagged asset with

```sh
botmux plugin install github:dafeizhou/botmux-plugin-lark-cli-inbound@v0.1.0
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

The service mode is `auto`. Select the inbound-only plugin for the matching account in Botmux and align the host's scopes and prefixes. Keep one matching inbound reader ready. To target a specific bot, add `--bot <name-or-index>` to the enable command. Stop the service before reinstalling or removing it.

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
| `triggerPrefixes` | `[]` | Nonempty list of case-insensitive tokens, 1–32 characters each, no whitespace. An empty list activates no reader |
| `allowOwnerPrefixedCommands` | `false` | Accept owner-authored prefixed questions in eligible groups and verified self DMs |
| `allowOwnerSelfChatId` | `""` | Pin one verified owner self DM for direct reads. Legacy `null` also disables the pin |
| `allowOwnerGroupDecisionCommands` | `false` | Accept strict owner text replies to group threads using `/ok`, `/reject` or `/cancel`. Discovery adds only a search for `/ok` |
| `ownerSendSignature` | `""` | An optional nonempty signature suppresses messages containing it. Empty skips this check and leaves identity and duplicate checks in place |

`LARK_CLI_BIN` overrides `cliBin`. `LARK_CLI_INBOUND_PORT` overrides the port. `LARK_CLI_INBOUND_CONFIG` selects the config file ahead of the host's `api.config.path`. The runner falls back to `BOTMUX_PLUGIN_HOME/config.json`. Use an absolute path for the file override and set overrides in the host's service environment.

A missing file or invalid configuration leaves the loopback service running with `ready: false`, `authenticated: false` and reason `config_missing` or `config_invalid`. Poll and reaction requests return 503. There are no CLI calls, background reads or outbound requests in this state. A login change, expired token or identity mismatch also blocks reads.

### Choose the smallest scope

- [Allowlist](https://github.com/dafeizhou/botmux-plugin-lark-cli-inbound/blob/main/examples/config.allowlist.example.json) reads only the named internal group and DM. Try a message such as `/ask status`. Direct self reads also require the self chat ID in the allowlist.
- [Self chat](https://github.com/dafeizhou/botmux-plugin-lark-cli-inbound/blob/main/examples/config.self-chat.example.json) pins just one DM and enables owner questions. Its peer must be the owner. A message the owner sends to another person never qualifies.
- [All internal](https://github.com/dafeizhou/botmux-plugin-lark-cli-inbound/blob/main/examples/config.all-internal.example.json) explicitly enables both discovery modes. A guest in a discovered group must actually mention the owner before the prefix. Internal human DMs require a verified user peer, matching sender and a nonempty question after the prefix. Approval commands cannot be DM discovery prefixes.

In either discovery mode, `allowChatIds` must be empty or contain only the pinned self chat. It cannot add a second fixed reader. A self pin is optional for all-human search. Owner questions always require the owner opt-in. Forwarded or attached owner and discovered questions are ignored. The plugin never downloads attachments.

## Trust model and delivery limits

- The service binds only to `127.0.0.1`. Botmux supplies the bearer and plugin ID. The bridge compares fixed-length digests of both headers in constant time. `GET /status` exposes readiness, `features.react` and a policy summary without chat or owner IDs.
- `POST /inbound/poll` accepts only the configured app's `personal-substitute:<appId>` session. Version 1 of `effectivePolicy` intersects local scopes and prefixes, with either exclusion list taking priority. Unknown policy versions are rejected. Botmux still controls admission and replies.
- The CLI runs serially through `execFile` without a shell and with an environment allowlist. No bridge token or token override is forwarded. Protect the executable, config file and PATH as trusted inputs. The signed-in CLI manages its own credentials.
- Cold start uses `since="now"` to skip history. Acknowledge a batch with its returned cursor. A retry of the same unacknowledged batch under the same policy and limit preserves IDs. Cursors and duplicate suppression live in memory. Restart establishes a new baseline, so downtime can lose messages.
- Discovery searches use whole UTC seconds and recheck millisecond creation times via `mget`. The search overlap is 60 seconds, direct reads overlap by 5 seconds, chat checks cache for 30 seconds, and searches are paced by 2.5 seconds. Each query is capped at 3 pages of 35 results. Index delay, rotating queries, large bursts and stale metadata can affect delivery. This is a polling bridge, without a complete-history guarantee.
- `POST /react` accepts only `OnIt` and `DONE`. Botmux should supply a stable `turnKey` and preserve the returned `reactionId`. Removal checks ownership and never lists or bulk-deletes reactions. Only `OnIt` handles, target and ownership fields and timestamps are atomically stored in `owned-reactions.json` with mode `0600`. Message bodies and credentials stay out of this ledger. `DONE` deduplication is short-lived and in memory.
- On disconnect, the bridge attempts to undo an in-flight `OnIt` by handle. On restart, matching entries are checked and cleaned serially at least one second apart. Entries older than 24 hours expire locally. A lost handle or revoked access can leave a reaction visible. Writes have a six-second timeout and no automatic retry.

## Development and releases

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
