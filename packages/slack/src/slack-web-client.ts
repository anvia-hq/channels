import { WebClient } from "@slack/web-api";
import { splitChannelText } from "@anvia/channel";
import type { ChannelMessage, ChannelOutboundAttachment } from "@anvia/channel";
import { readBoundedResponseBuffer } from "@anvia/channel/adapter";
import { postSlackFiles } from "./file-delivery.js";
import { isSlackDownloadUrl } from "./identifiers.js";
import type { SlackPersona, SlackSentMessage, SlackUploadFile } from "./types.js";

export type SlackWebClient = Readonly<{
  authenticate(): Promise<unknown>;
  postMessage(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
  ): Promise<unknown>;
  updateMessage(channelId: string, timestamp: string, message: ChannelMessage): Promise<unknown>;
  deleteMessage(channelId: string, timestamp: string): Promise<unknown>;
  addReaction(channelId: string, timestamp: string, reaction: string): Promise<unknown>;
  removeReaction(channelId: string, timestamp: string, reaction: string): Promise<unknown>;
  postFileMessage(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
    maximumBytes: number,
  ): Promise<SlackSentMessage>;
  postFiles(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
    files: readonly SlackUploadFile[],
  ): Promise<SlackSentMessage>;
  deleteFile(fileId: string): Promise<unknown>;
  downloadFile(url: string, maximumBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  setThreadStatus(channelId: string, threadTimestamp: string, status: string): Promise<unknown>;
}>;

export type SlackWebClientOptions = Readonly<{
  fetch?: typeof globalThis.fetch | undefined;
  timeoutMs?: number | undefined;
  persona?: SlackPersona | undefined;
}>;

export function createSlackWebClient(
  botToken: string,
  options: SlackWebClientOptions = {},
): SlackWebClient {
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  const client = new WebClient(
    botToken,
    options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs },
  );
  const persona = personaFields(options.persona);
  return {
    authenticate: () => client.auth.test(),
    postMessage: (channelId, threadTimestamp, message) => {
      const request = {
        channel: channelId,
        ...slackMessageBody(message),
        ...persona,
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      } as Parameters<typeof client.chat.postMessage>[0];

      if (threadTimestamp !== undefined) request.thread_ts = threadTimestamp;

      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      return client.chat.postMessage(request);
    },
    updateMessage: (channelId, timestamp, message) =>
      client.chat.update({
        channel: channelId,
        ts: timestamp,
        ...slackMessageBody(message, true),
        link_names: false,
      } as Parameters<typeof client.chat.update>[0]),
    deleteMessage: (channelId, timestamp) =>
      client.chat.delete({ channel: channelId, ts: timestamp }),
    addReaction: (channelId, timestamp, reaction) =>
      client.reactions.add({ channel: channelId, timestamp, name: reaction }),
    removeReaction: (channelId, timestamp, reaction) =>
      client.reactions.remove({ channel: channelId, timestamp, name: reaction }),
    postFileMessage: async (channelId, threadTimestamp, message, maximumBytes) => {
      const files: SlackUploadFile[] = [];
      for (const attachment of message.attachments ?? []) {
        files.push({
          bytes: await outboundAttachmentBytes(attachment, fetchImplementation, maximumBytes),
          filename: attachment.filename ?? "attachment",
        });
      }
      return postSlackFiles(
        client,
        fetchImplementation,
        channelId,
        threadTimestamp,
        slackMessageBody(message),
        files,
      );
    },
    postFiles: (channelId, threadTimestamp, message, files) =>
      postSlackFiles(
        client,
        fetchImplementation,
        channelId,
        threadTimestamp,
        slackMessageBody(message),
        files,
      ),
    deleteFile: (fileId) => client.files.delete({ file: fileId }),
    downloadFile: (url, maximumBytes, signal) =>
      downloadSlackAttachment(url, {
        botToken,
        maximumBytes,
        fetch: fetchImplementation,
        signal,
      }),
    setThreadStatus: (channelId, threadTimestamp, status) =>
      client.assistant.threads.setStatus({
        channel_id: channelId,
        thread_ts: threadTimestamp,
        status,
      }),
  };
}

const DEFAULT_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export type DownloadSlackAttachmentOptions = Readonly<{
  botToken: string;
  maximumBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  fetch?: typeof globalThis.fetch | undefined;
}>;

export async function downloadSlackAttachment(
  url: string,
  options: DownloadSlackAttachmentOptions,
): Promise<Uint8Array> {
  const { botToken, signal } = options;
  const maximumBytes = options.maximumBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;

  if (typeof botToken !== "string" || botToken.trim().length === 0) {
    throw new TypeError("Slack bot token must not be empty");
  }

  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
    throw new TypeError("Slack maximum attachment size must be a positive integer");
  }

  if (!isSlackDownloadUrl(url)) {
    throw new TypeError("Slack file download URL is not a Slack-controlled HTTPS URL");
  }

  try {
    const request: RequestInit = {
      headers: { authorization: `Bearer ${botToken}` },
      redirect: "error",
    };

    if (signal !== undefined) request.signal = signal;

    const response = await (options.fetch ?? globalThis.fetch)(url, request);

    if (!response.ok) {
      throw new Error(`Slack file download failed with HTTP ${response.status}`);
    }

    return await readBoundedResponseBuffer(response, {
      maximumBytes,
      label: "Slack attachment",
    });
  } catch (error) {
    if (error instanceof RangeError || signal?.aborted === true) throw error;

    throw new Error("Slack file download failed", { cause: error });
  }
}

function personaFields(persona: SlackPersona | undefined): Readonly<Record<string, string>> {
  if (persona === undefined) return {};

  const fields: Record<string, string> = {};

  if (persona.username !== undefined) fields.username = persona.username;

  if (persona.iconUrl !== undefined) fields.icon_url = persona.iconUrl;

  if (persona.iconEmoji !== undefined) fields.icon_emoji = persona.iconEmoji;

  return fields;
}

export function sanitizeSlackMessage(
  message: ChannelMessage,
  allowedMentionUserIds: readonly string[] = [],
): ChannelMessage {
  const sanitized: {
    text: string;
    actions?: NonNullable<ChannelMessage["actions"]>;
    attachments?: NonNullable<ChannelMessage["attachments"]>;
    replyToMessageId?: string;
  } = {
    text:
      message.text.length === 0
        ? "\u200b"
        : sanitizeSlackMentions(message.text, { allowedMentionUserIds }),
  };

  if (message.actions !== undefined) sanitized.actions = message.actions;

  if (message.attachments !== undefined) sanitized.attachments = message.attachments;

  if (message.replyToMessageId !== undefined) {
    sanitized.replyToMessageId = message.replyToMessageId;
  }

  return sanitized;
}

export function slackMessageBody(
  message: ChannelMessage,
  editing = false,
): Readonly<Record<string, unknown>> {
  const actions = message.actions;

  if (actions === undefined) {
    if (editing) return { text: message.text, blocks: [] };

    return { text: message.text };
  }

  return {
    text: message.text,
    blocks: [
      ...splitChannelText({ text: message.text, maximumLength: 3_000 }).map((text) => ({
        type: "section",
        text: { type: "mrkdwn", text },
      })),
      {
        type: "actions",
        elements: actions.map((action) => {
          const button: Record<string, unknown> = {
            type: "button",
            action_id: action.id,
            value: action.id,
            text: { type: "plain_text", text: action.label },
          };

          if (action.style !== undefined && action.style !== "default") {
            button.style = action.style;
          }

          return button;
        }),
      },
    ],
  };
}

export type SanitizeSlackMentionsOptions = Readonly<{
  allowedMentionUserIds?: readonly string[] | undefined;
}>;

export function sanitizeSlackMentions(
  text: string,
  options: SanitizeSlackMentionsOptions = {},
): string {
  const allowed = new Set(options.allowedMentionUserIds ?? []);

  return text.replace(/<([@#!])([^>\n]+)>/g, (match, sigil: string, body: string) => {
    if (sigil === "@" && !body.includes("<") && allowed.has(body.split("|")[0] ?? "")) return match;

    return `&lt;${sigil}${body}&gt;`;
  });
}

async function outboundAttachmentBytes(
  attachment: ChannelOutboundAttachment,
  fetchImplementation: typeof globalThis.fetch,
  maximumBytes: number,
): Promise<Uint8Array> {
  if (attachment.size !== undefined && attachment.size > maximumBytes) {
    throw new RangeError(`Slack attachment must not exceed ${maximumBytes} bytes`);
  }

  if (attachment.source.type === "data") {
    const bytes = Buffer.from(attachment.source.data, "base64");

    if (bytes.byteLength > maximumBytes) {
      throw new RangeError(`Slack attachment must not exceed ${maximumBytes} bytes`);
    }

    return bytes;
  }

  let response: Response;
  try {
    response = await fetchImplementation(attachment.source.url, { redirect: "error" });
  } catch {
    throw new Error("Slack attachment download failed");
  }

  if (!response.ok) {
    throw new Error(`Slack attachment download failed with HTTP ${response.status}`);
  }

  return readBoundedResponseBuffer(response, {
    maximumBytes,
    label: "Slack attachment",
  });
}
