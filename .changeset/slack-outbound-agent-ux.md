---
"@anvia/slack": minor
---

Add outbound-only channels (`slack({ botToken })`) with `persona`, `timeoutMs`, and `allowedMentionUserIds`; `slackMessageRef` for reacting to and editing inbound messages; `sendFiles` for `Uint8Array` uploads; a standalone `downloadSlackAttachment`; `createSlackUserDirectory` for sender display names; `mentionIds` and bot-ID mention detection; `setThreadStatus` and opt-in `showTyping` through `assistant.threads.setStatus`. Optional options now accept an explicit `undefined`, and raw `channelType` is `undefined` when Slack omits it instead of being guessed.

Breaking for custom integrations: `SlackTransport` gains `sendFiles` and `setThreadStatus`, and `SlackWebClient.downloadFile` now resolves to `Uint8Array`.
