# `@anvia/slack` guide

`@anvia/slack` combines Socket Mode for inbound events with Slack Web API calls for outbound
messages. Start with `slack()` unless the host application already owns a Slack transport.

## Which utility should I use?

| Task                                            | Utility                                                    |
| ----------------------------------------------- | ---------------------------------------------------------- |
| Normal Socket Mode application or agent         | `slack()`                                                  |
| Inject an existing transport                    | `new SlackChannel({ transport })`                          |
| Use the built-in Socket Mode transport directly | `SlackSocketTransport`                                     |
| Implement a replacement transport               | `SlackTransport` interface                                 |
| Parse raw Socket Mode payloads                  | `parseSlackSocketEvent()`, `parseSlackSocketInteraction()` |
| Normalize validated Slack values                | `normalizeSlackEvent()`                                    |
| Normalize only messages or actions              | `normalizeSlackMessage()`, `normalizeSlackAction()`        |
| Validate Slack IDs or message timestamps        | `validateSlackId()`, `validateSlackTimestamp()`            |

Normal applications need `slack()` and `sendChannelMessage()`. Parsing helpers are for custom
transports and tests.

## Configure the Slack app

1. Create a Slack app and enable **Socket Mode**.
2. Create an app-level token with `connections:write`; pass it as `appToken`.
3. Install the app with a bot token containing `chat:write`.
4. Add `app_mentions:read` plus the history scopes matching received conversations. A minimal
   direct-message setup uses `im:history`; broader subscriptions use `channels:history`,
   `groups:history`, or `mpim:history` as applicable.
5. Add `files:read` for attachment downloads and outbound file-message lookup, `files:write` for
   outbound attachments and their deletion, and
   `reactions:write` for `channel.react()`. To receive reaction lifecycle events, also add
   `reactions:read` and subscribe to `reaction_added` and `reaction_removed`.
6. Subscribe to `app_mention` and `message.im` for mention-driven channels and direct messages.
7. Enable **Interactivity & Shortcuts** for portable action buttons.
8. Reinstall the app after changing scopes or subscriptions, and invite it to channels where it
   should receive mentions.

Request only the scopes used by the application. `chat:write.public` is needed only when the app
must proactively post to public channels it has not joined. Refer to Slack's
[OAuth scope catalog](https://api.slack.com/scopes) and
[Events API guide](https://api.slack.com/apis/connections/events-api) when selecting additional
features.

## Create the adapter

```ts
import { slack } from "@anvia/slack";

const channel = slack({
  appToken: process.env.SLACK_APP_TOKEN!,
  botToken: process.env.SLACK_BOT_TOKEN!,
  maximumAttachmentBytes: 20 * 1024 * 1024,
  onError(error, context) {
    console.error("slack", context.operation, error);
  },
});
```

The app token should begin with `xapp-`; the installed bot token should begin with `xoxb-`. Never
log either token.

## Send proactively

Outbound Web API calls do not require Socket Mode to be started:

```ts
import { sendChannelMessage } from "@anvia/channel";

await sendChannelMessage({
  channel,
  address: { platform: "slack", conversationId: process.env.SLACK_CHANNEL_ID! },
  message: {
    text: "The import needs review.",
    attachments: [
      {
        type: "file",
        mediaType: "text/csv",
        filename: "invalid-rows.csv",
        source: { type: "data", data: csvBuffer.toString("base64") },
      },
    ],
  },
});
```

The transport prepares all attachments, stages the uploads, then publishes the files and text (or
Block Kit actions) together with one `files.completeUploadExternal` call. A failed preparation or
upload does not leave a separate text post for a retry to duplicate. Known uploads are cleaned up
on failure; a cleanup failure is reported with the original error in an `AggregateError`.

Keep the complete returned `SentChannelMessage`, including its opaque `id`. For file messages the
ID includes the Slack timestamp and uploaded file IDs, so `channel.delete(sent)` removes both the
files and the message even after serialization or a process restart. Deletion can be retried after
partial cleanup. As with other Slack API operations, network failures and failed cleanup can leave
an uncertain delivery outcome; this is not an exactly-once guarantee across API failures.

## Receive normalized events

```ts
await channel.start(async (event) => {
  if (event.type === "message") {
    console.log(event.text, event.attachments, event.conversation.threadId);
  }
  if (event.type === "action") {
    console.log(event.actionId);
  }
});
```

Socket envelopes and interactive payloads are acknowledged before handler execution. Duplicate
deliveries are suppressed with bounded in-memory keys. Bot-authored events are filtered before the
application handler runs.

## Threads and replies

Slack thread timestamps map directly to `ChannelAddress.threadId`. `replyToMessageId` takes
precedence when explicitly provided; otherwise sends to the address thread:

```ts
const address: { platform: string; conversationId: string; threadId?: string } = {
  platform: "slack",
  conversationId: event.conversation.id,
};
if (event.conversation.threadId !== undefined) {
  address.threadId = event.conversation.threadId;
}

await channel.send(address, { text: "Following up in this thread." });
```

Thread IDs are Slack timestamps such as `1712345678.123456`. Text-only message IDs are timestamps;
file-message IDs also carry file IDs. Pass the full returned ID to `replyToMessageId` and preserve
it for edits, reactions, and deletion.

## Attachments and generated text

Incoming private file URLs are retained only inside the validated Slack transport value.
`channel.loadAttachment()` performs an authenticated, size-capped download and returns base64 data;
the token-bearing URL is never placed in the agent prompt.

The adapter escapes Slack control mentions such as `<@U123>` and `<!channel>` in outbound text so
model-generated output does not unexpectedly notify users or channels. Pass
`allowedMentionUserIds: ["U123"]` to let specific `<@U…>` mentions through, or call
`sanitizeSlackMentions(text, { allowedMentionUserIds })` directly.

### Thread status

`channel.setThreadStatus(address, "Analyzing charts…")` calls `assistant.threads.setStatus` (scope
`assistant:write`, assistant threads only); an empty string clears it. Configure
`slack({ threadStatus: "Thinking…" })` to also advertise `capabilities.typing` and map `showTyping`
to that status. Without `threadStatus`, `capabilities.typing` stays absent and the channel-agent
placeholder provides progress feedback.

### Outbound-only and persona delivery

Omit `appToken` for a send-only channel that never opens Socket Mode: `slack({ botToken })`.
`start()` rejects on such a channel. Use it for agent bots that only post. Options:

- `persona: { username, iconUrl, iconEmoji }` overrides the sender identity of text messages
  (`chat:write.customize`). Slack ignores personas on file uploads.
- `timeoutMs` bounds each Web API request. Slack `429` responses are retried after `Retry-After` by
  the Web API client.

### References, files, and identity helpers

- `slackMessageRef(event)` builds the `{ id, address }` handle for an inbound event, so
  `channel.react(ref, "eyes")`, `edit`, and `delete` work on user messages without constructing a
  sent-message handle by hand.
- `channel.sendFiles(address, { text, files: [{ filename, bytes }], replyToMessageId })` uploads
  `Uint8Array` data with no base64 round trip. All files in a call publish as one message.
- `downloadSlackAttachment(url, { botToken, maximumBytes, signal })` downloads a Slack file in a
  worker that only has the serialized `event.raw.files[].privateDownloadUrl`. It accepts Slack HTTPS
  URLs only, rejects redirects, and enforces the byte limit (20 MiB by default).
- `createSlackUserDirectory({ botToken })` caches `users.info` display names (`users:read`). Pass it
  as `slack({ userDirectory })` to fill `sender.displayName`. Failed lookups are reported to
  `onError` and the event is still delivered.
- `mentionedBot` also matches the app's bot ID (`<@B…>` from Slack mobile). Add other bots with
  `mentionIds: ["U…"]`.
- Raw `channelType` is `undefined` when Slack omits it (reactions, commands); the normalized
  conversation kind is then inferred from the channel ID (`D…` is direct).

## Agent integration

```ts
import { createChannelAgent } from "@anvia/channel-agent";

const service = createChannelAgent({
  channel,
  agent,
  streaming: { placeholder: "Thinking…" },
});
await service.start();
```

The default filter responds to direct messages and channel mentions/replies. Broader Slack event
subscriptions do not automatically broaden this filter; customize `shouldHandle` when required.

## Low-level extension path

Inject `SlackTransport` when another layer owns Socket Mode or when tests need a fake transport:

```ts
import { SlackChannel } from "@anvia/slack";

const channel = new SlackChannel({ transport: existingSlackTransport });
```

The transport must parse and validate external payloads before emitting `SlackSocketEvent`,
acknowledge Slack envelopes promptly, and drain active handlers during shutdown. A file delivery
returns `SlackSentMessage.fileIds`; callers using the transport directly must pass these as the
third argument to `transport.delete(channelId, timestamp, fileIds)`. Injected `SlackWebClient`
implementations provide `postFileMessage` for a complete file delivery and `deleteFile` for cleanup.

## Shutdown

```ts
await channel.stop();
```

Stopping detaches listeners, disconnects Socket Mode, and waits for in-flight deliveries. Stop the
channel-agent service instead when it owns the channel.
