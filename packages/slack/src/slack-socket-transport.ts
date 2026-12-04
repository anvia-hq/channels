import { SocketModeClient } from "@slack/socket-mode";
import { BoundedSet, isRecord, reportErrorSafely } from "@anvia/channel/adapter";
import { isSlackId } from "./identifiers.js";
import { slackMessageBody } from "./slack-web-client.js";
import type { SlackWebClient } from "./slack-web-client.js";
import { SlackWebTransport, validateToken } from "./slack-web-transport.js";
import type { SlackWebTransportOptions } from "./slack-web-transport.js";
import {
  parseSlackSocketCommand,
  parseSlackSocketEvent,
  parseSlackSocketInteraction,
} from "./socket-event.js";
import type {
  SlackIdentity,
  SlackSocketEvent,
  SlackTransport,
  SlackTransportHandler,
} from "./types.js";

export { slackMessageBody };
export type { SlackWebClient };

const MAX_REMEMBERED_KEYS = 1_000;

export type SlackSocketTransportOptions = SlackWebTransportOptions &
  Readonly<{
    appToken: string;
    onError?: ((error: unknown) => void | Promise<void>) | undefined;
  }>;

export class SlackSocketTransport extends SlackWebTransport implements SlackTransport {
  private readonly socket: SocketModeClient;
  private readonly onError: SlackSocketTransportOptions["onError"];
  private readonly deliveries = new Set<Promise<void>>();
  private readonly handledEvents = new BoundedSet<string>(MAX_REMEMBERED_KEYS);
  private readonly activeEvents = new BoundedSet<string>(MAX_REMEMBERED_KEYS);
  private slackEventListener: ((request: unknown) => void) | undefined;
  private socketErrorListener: ((error: unknown) => void) | undefined;
  private running = false;

  constructor(options: SlackSocketTransportOptions, webClient?: SlackWebClient) {
    super(options, webClient);
    validateToken(options.appToken, "Slack app-level token");
    this.socket = new SocketModeClient({ appToken: options.appToken });
    this.onError = options.onError;

    this.socket.on("reconnecting", () => {
      void this.reportError(new Error("Slack Socket Mode connection lost; reconnecting"));
    });
    this.socket.on("disconnected", () => {
      void this.reportError(new Error("Slack Socket Mode disconnected"));
    });
  }

  override async start(handler: SlackTransportHandler): Promise<void> {
    if (this.running) {
      throw new Error("Slack Socket Mode transport is already running");
    }

    if (typeof handler !== "function") throw new TypeError("Slack transport handler is required");

    this.running = true;

    let identity: SlackIdentity;
    try {
      identity = await this.authenticate();
    } catch (error) {
      this.running = false;
      throw error;
    }

    if (!this.running) return;

    const slackEventListener = (request: unknown) => {
      const delivery: Promise<void> = this.receive(request, identity, handler)
        .catch((error: unknown) => this.reportError(error))
        .finally(() => this.deliveries.delete(delivery));
      this.deliveries.add(delivery);
    };
    const socketErrorListener = (error: unknown) => {
      void this.reportError(error);
    };

    this.socket.on("slack_event", slackEventListener);
    this.socket.on("error", socketErrorListener);
    this.slackEventListener = slackEventListener;
    this.socketErrorListener = socketErrorListener;

    try {
      await this.socket.start();

      if (!this.running) await this.socket.disconnect();
    } catch (error) {
      this.detachListeners(slackEventListener, socketErrorListener);
      this.running = false;
      try {
        await this.socket.disconnect();
      } catch (disconnectError) {
        await this.reportError(disconnectError);
      }
      throw error;
    }
  }

  override async stop(): Promise<void> {
    if (!this.running) return;

    this.running = false;
    const slackEventListener = this.slackEventListener;
    const socketErrorListener = this.socketErrorListener;

    if (slackEventListener === undefined || socketErrorListener === undefined) return;

    this.detachListeners(slackEventListener, socketErrorListener);
    try {
      await this.socket.disconnect();
    } finally {
      await Promise.all(this.deliveries);
    }
  }

  private async authenticate(): Promise<SlackIdentity> {
    const response = await this.web.authenticate();

    if (!isRecord(response) || !isSlackId(response.team_id) || !isSlackId(response.user_id)) {
      throw new TypeError("Slack auth.test response is invalid");
    }

    return {
      teamId: response.team_id,
      botUserId: response.user_id,
      botId: isSlackId(response.bot_id) ? response.bot_id : undefined,
    };
  }

  private async receive(
    value: unknown,
    identity: SlackIdentity,
    handler: SlackTransportHandler,
  ): Promise<void> {
    const request = socketRequest(value);

    if (request === undefined) return;

    await request.ack();
    let event: SlackSocketEvent | undefined;

    if (request.type === "events_api") {
      event = parseSlackSocketEvent(request.body, identity);
    } else if (request.type === "interactive") {
      event = parseSlackSocketInteraction(request.body, identity);
    } else if (request.type === "slash_commands") {
      event = parseSlackSocketCommand(request.body, identity);
    }

    if (event === undefined) return;

    await this.deliverOnce(request.type, event, handler);
  }

  private async deliverOnce(
    requestType: string,
    event: SlackSocketEvent,
    handler: SlackTransportHandler,
  ): Promise<void> {
    const keys = eventKeys(requestType, event);

    if (keys.some((key) => this.handledEvents.has(key) || this.activeEvents.has(key))) return;

    for (const key of keys) this.activeEvents.add(key);

    try {
      await handler(event);

      for (const key of keys) this.handledEvents.add(key);
    } finally {
      for (const key of keys) this.activeEvents.delete(key);
    }
  }

  private detachListeners(
    slackEventListener: (request: unknown) => void,
    socketErrorListener: (error: unknown) => void,
  ): void {
    this.socket.off("slack_event", slackEventListener);
    this.socket.off("error", socketErrorListener);

    if (this.slackEventListener === slackEventListener) {
      this.slackEventListener = undefined;
      this.socketErrorListener = undefined;
    }
  }

  private reportError(error: unknown): Promise<void> {
    return reportErrorSafely(this.onError, error);
  }
}

function eventKeys(requestType: string, event: SlackSocketEvent): readonly string[] {
  const eventKey = `${requestType}:${event.eventId}`;

  if (event.type !== "message" && event.type !== "app_mention") return [eventKey];

  return [eventKey, `message:${event.teamId}:${event.channelId}:${event.timestamp}`];
}

function socketRequest(value: unknown):
  | Readonly<{
      type: string;
      body: unknown;
      ack: () => Promise<void>;
    }>
  | undefined {
  if (!isRecord(value) || typeof value.type !== "string" || typeof value.ack !== "function") {
    return undefined;
  }

  const ack = value.ack;
  return {
    type: value.type,
    body: value.body,
    ack: async () => ack(),
  };
}
