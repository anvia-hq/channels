import { WebClient } from "@slack/web-api";
import { BoundedMap, isRecord } from "@anvia/channel/adapter";
import { validateSlackId } from "./identifiers.js";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAXIMUM_ENTRIES = 1_000;

export type SlackUserDirectory = Readonly<{
  displayName(userId: string): Promise<string | undefined>;
}>;

export type SlackUserDirectoryOptions = Readonly<{
  botToken?: string | undefined;
  lookup?: ((userId: string) => Promise<string | undefined>) | undefined;
  ttlMs?: number | undefined;
  maximumEntries?: number | undefined;
  now?: (() => number) | undefined;
}>;

type Entry = Readonly<{ name: string | undefined; expiresAt: number }>;

export function createSlackUserDirectory(options: SlackUserDirectoryOptions): SlackUserDirectory {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const lookup = options.lookup ?? usersInfoLookup(options.botToken);

  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("Slack user directory TTL must be a positive number");
  }

  const cache = new BoundedMap<string, Entry>(options.maximumEntries ?? DEFAULT_MAXIMUM_ENTRIES);
  const pending = new Map<string, Promise<string | undefined>>();

  return {
    async displayName(userId) {
      validateSlackId(userId, "Slack user ID");
      const cached = cache.get(userId);

      if (cached !== undefined && cached.expiresAt > now()) return cached.name;

      const inFlight = pending.get(userId);

      if (inFlight !== undefined) return inFlight;

      const request = lookup(userId)
        .then((name) => {
          cache.set(userId, { name, expiresAt: now() + ttlMs });
          return name;
        })
        .finally(() => pending.delete(userId));
      pending.set(userId, request);
      return request;
    },
  };
}

function usersInfoLookup(
  botToken: string | undefined,
): (userId: string) => Promise<string | undefined> {
  if (botToken === undefined || botToken.trim().length === 0) {
    throw new TypeError("Slack user directory requires a botToken or a lookup function");
  }

  const client = new WebClient(botToken);
  return async (userId) => {
    const response = await client.users.info({ user: userId });
    const user: unknown = response.user;

    if (!isRecord(user)) return undefined;

    const profile = isRecord(user.profile) ? user.profile : {};

    for (const candidate of [profile.display_name, profile.real_name, user.real_name, user.name]) {
      if (typeof candidate === "string" && candidate.length > 0) return candidate;
    }

    return undefined;
  };
}
