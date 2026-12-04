import { vi } from "vitest";
import type {
  SlackSocketEvent,
  SlackSocketMessage,
  SlackSentMessage,
  SlackTransport,
  SlackTransportHandler,
} from "../src/index.js";

export type FakeSlackTransport = Readonly<{
  transport: SlackTransport;
  start: ReturnType<typeof vi.fn<SlackTransport["start"]>>;
  stop: ReturnType<typeof vi.fn<SlackTransport["stop"]>>;
  send: ReturnType<typeof vi.fn<SlackTransport["send"]>>;
  edit: ReturnType<typeof vi.fn<SlackTransport["edit"]>>;
  delete: ReturnType<typeof vi.fn<SlackTransport["delete"]>>;
  react: ReturnType<typeof vi.fn<SlackTransport["react"]>>;
  removeReaction: ReturnType<typeof vi.fn<SlackTransport["removeReaction"]>>;
  loadAttachment: ReturnType<typeof vi.fn<SlackTransport["loadAttachment"]>>;
  sendFiles: ReturnType<typeof vi.fn<SlackTransport["sendFiles"]>>;
  setThreadStatus: ReturnType<typeof vi.fn<SlackTransport["setThreadStatus"]>>;
  emit(event: SlackSocketEvent): Promise<void>;
}>;

export function fakeTransport(): FakeSlackTransport {
  let handler: SlackTransportHandler | undefined;
  const start = vi.fn<SlackTransport["start"]>(async (nextHandler) => {
    handler = nextHandler;
  });
  const stop = vi.fn<SlackTransport["stop"]>(async () => undefined);
  const send = vi.fn<SlackTransport["send"]>(async (channelId, threadTimestamp) => {
    const sent: { -readonly [Key in keyof SlackSentMessage]: SlackSentMessage[Key] } = {
      channelId,
      timestamp: "1700000001.000002",
    };

    if (threadTimestamp !== undefined) sent.threadTimestamp = threadTimestamp;

    return sent;
  });
  const edit = vi.fn<SlackTransport["edit"]>(async () => undefined);
  const deleteMessage = vi.fn<SlackTransport["delete"]>(async () => undefined);
  const react = vi.fn<SlackTransport["react"]>(async () => undefined);
  const removeReaction = vi.fn<SlackTransport["removeReaction"]>(async () => undefined);
  const loadAttachment = vi.fn<SlackTransport["loadAttachment"]>(async () => ({
    type: "data",
    data: "ZmFrZQ==",
  }));

  const sendFiles = vi.fn<SlackTransport["sendFiles"]>(async (channelId, threadTimestamp) => ({
    channelId,
    timestamp: "1700000001.000002",
    fileIds: ["F1"],
    threadTimestamp,
  }));
  const setThreadStatus = vi.fn<SlackTransport["setThreadStatus"]>(async () => undefined);

  return {
    transport: {
      start,
      stop,
      send,
      edit,
      delete: deleteMessage,
      react,
      removeReaction,
      loadAttachment,
      sendFiles,
      setThreadStatus,
    },
    start,
    stop,
    send,
    edit,
    delete: deleteMessage,
    react,
    removeReaction,
    loadAttachment,
    sendFiles,
    setThreadStatus,
    async emit(message) {
      if (handler === undefined) throw new Error("Fake Slack transport is not running");

      await handler(message);
    },
  };
}

export function slackMessage(overrides: Partial<SlackSocketMessage> = {}): SlackSocketMessage {
  return {
    eventId: "Ev1",
    type: "app_mention",
    teamId: "T1",
    channelId: "C1",
    channelType: "channel",
    timestamp: "1700000000.000001",
    senderId: "U1",
    senderDisplayName: "Indra",
    senderBot: false,
    text: "hello <@U2>",
    files: [],
    botUserId: "U2",
    ...overrides,
  };
}
