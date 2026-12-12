# `@anvia/channel-agent`

See the [end-to-end integration guide](../../docs/channel-agent.md) for filtering, sessions,
attachments, interactions, and shutdown.

Connect an Anvia agent to any `@anvia/channel` adapter.

```ts
import { createChannelAgent } from "@anvia/channel-agent";

const service = createChannelAgent({
  channel,
  agent,
  streaming: {
    placeholder: "Thinking…",
    editIntervalMs: 750,
  },
  onError(error, context) {
    // Send errors to your application logger or observability system.
  },
});

await service.start();

// During graceful application shutdown:
await service.stop();
```

By default, the service handles direct messages and group messages that mention or reply to the
bot. Runs within one conversation or thread are serialized, while unrelated conversations may run
concurrently. Long answers are split using the platform adapter's message boundary.

## Multimodal input

Images and other attached files are converted to Anvia multimodal user content automatically.
Image attachments become image parts; audio, video, PDFs, and other documents become file parts.
Text-only messages keep the original string prompt shape.

Loading is bounded by default to 10 attachments, 20 MiB per attachment, 50 MiB total, and two
concurrent loads. Adjust these application limits with `multimodal`, or set `multimodal: false` to
reject messages containing attachments before invoking the model:

```ts
const service = createChannelAgent({
  channel,
  agent,
  multimodal: {
    maximumAttachments: 5,
    maximumAttachmentBytes: 10 * 1024 * 1024,
    maximumTotalAttachmentBytes: 25 * 1024 * 1024,
    attachmentConcurrency: 2,
  },
});
```

Custom prompt builders receive a request object with the event, the channel, and an abort signal.
Use the exported helper when adding application-specific text while preserving attachments:

```ts
import { channelMessagePrompt, createChannelAgent } from "@anvia/channel-agent";

const service = createChannelAgent({
  channel,
  agent,
  async createPrompt(request) {
    const prompt = await channelMessagePrompt({
      channel: request.context.channel,
      event: request.event,
      signal: request.context.abortSignal,
    });
    // Return `prompt` directly, or transform its user content for your application.
    return prompt;
  },
});
```

Custom prompt builders own their attachment policy; pass the same limit options to
`channelMessagePrompt` when needed. URL-backed attachments must include their byte size. The
selected Anvia model/provider must support the received media type. Attachment loading errors
follow the normal `prepare` error path and do not invoke the model.

Agents without a memory store run without a session automatically. For memory-enabled agents, the
default scope is isolated by platform, bot account, conversation, thread, and sender. Use the
shared-conversation strategy when everyone in a group or channel should see the same history:

```ts
import { channelConversationSession, createChannelAgent } from "@anvia/channel-agent";

const service = createChannelAgent({
  channel,
  agent,
  createSession: channelConversationSession,
});
```

`channelConversationUserSession` is the explicit name for the default sender-isolated strategy.
Return `undefined` from a custom `createSession` to run a particular event without memory.

In the default `deliveryMode: "response"`, streaming is enabled automatically when the agent model
reports streaming support. Set `streaming.enabled` explicitly to override detection. Set
`streaming.placeholder` to `false` to buffer the result and send only the final response.

## Tool-driven replies

Register `createChannelTools({ channel })` on the agent and set `deliveryMode: "tools"` on the
service when replies should be explicit tool calls rather than final assistant output. Instruct
the agent to use `channel_send` for user-facing messages. Tool mode allows multiple messages or
silence and does not publish model text, placeholders, or automatic error/empty-response messages.
Use `onOutcome` for application-side outcome handling and `onError` for failures.

Tools are bound to the current conversation and adapter instance. Capability-gated `channel_edit`,
`channel_react`, and `channel_delete` operate on the incoming message (reactions only) or messages
owned by the run. Owned receipts persist with approval/question continuations. The initial tools
support text only; operation-ID deduplication is process-local, not durable exactly-once delivery.
See the [tool-driven delivery guide](../../docs/channel-agent.md#tool-driven-delivery) for setup,
arguments, cancellation behavior, and retry limits. The [Slack example](../../examples/slack-agent)
uses this mode; default response delivery remains supported for existing applications.

## Questions and approvals

Anvia tool approvals and single-choice questions are rendered with native buttons when the adapter
advertises action support. Button identifiers contain only an opaque nonce and response selector;
continuations remain in the configured server-side store. Stale buttons and callbacks from another
sender or conversation cannot resume the pending interaction.

Text-only adapters retain the reply flow. Group replies must still satisfy `shouldHandle` (a
mention or reply to the bot by default), so an unrelated group message cannot satisfy an
interaction. Approval replies accept `approve`, `deny`, `yes`, or `no`. One question accepts a
single reply; multiple questions accept one answer per line. Choice labels and values are both
recognized. Free-text questions, multiple questions, and choices above the portable five-button
limit also use text replies.

The default approval prompt includes a bounded input preview and redacts common credential fields.
Applications should provide `interactions.render` when tool-specific redaction or presentation is
required. A custom renderer may return either a string or a `ChannelMessage`; default native
actions are added when the returned message does not already contain actions.

Pending continuations are held in a `MemoryChannelAgentInteractionStore` by default. Applications
that must survive a process restart should provide a durable `interactions.store`; continuations
must remain server-side and must not be sent to the platform. Rendering and response parsing are
customizable through `interactions.render`, `interactions.parseResponse`, and
`interactions.parseAction`. Custom actions returned by a renderer must have a matching
`parseAction` implementation. Set `interactions: false` to retain terminal, non-resumable rendering
instead.

Node.js 24 applications can use the included SQLite store without another dependency:

```ts
import { SqliteChannelAgentInteractionStore, createChannelAgent } from "@anvia/channel-agent";

const interactions = new SqliteChannelAgentInteractionStore({ database: "interactions.sqlite" });
const service = createChannelAgent({ channel, agent, interactions: { store: interactions } });
```

The store validates persisted continuations when they are read and atomically deletes a claimed
interaction with `DELETE … RETURNING`. Close stores that own their database during application
shutdown, restrict access to the database file, and encrypt its storage when continuations may
contain sensitive tool state. Agent outcome renderers may return a full `ChannelMessage`, including
outbound files.
Continuation stores and resumed tools do not provide exactly-once execution; make externally
mutating tools idempotent when retries are possible.

Interaction stores atomically `take({ key, interactionId })` a continuation before resuming it.
Durable
implementations should use a transaction or compare-and-delete operation so two application
instances cannot accept the same response concurrently. A failed resume restores the continuation
for retry, so external tool side effects still require idempotency.

```ts
const service = createChannelAgent({
  channel,
  agent,
  interactions: {
    store: durableInteractionStore,
    invalidResponseMessage: "Please answer using one of the listed choices.",
  },
});
```
