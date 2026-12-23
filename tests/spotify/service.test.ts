import type { Client } from "discord.js";
import { ActivityType, ChannelType, SnowflakeUtil } from "discord.js";
import { describe, expect, it, vi } from "vitest";

import type { SpotifyConfig } from "../../src/features/spotify/config.js";
import { createSpotifyNowPlayingHandler } from "../../src/features/spotify/handler.js";
import {
  createSpotifyCardOps,
  sweepLegacyNowPlayingCards,
} from "../../src/features/spotify/service.js";
import { NowPlayingStore } from "../../src/features/spotify/state.js";

const publicConfig: SpotifyConfig = {
  enabled: true,
  visibility: "public",
  embedChannelId: "chan-1",
  staleAfterMs: 60_000,
};

function missingMessageError(): Error {
  return Object.assign(new Error("Unknown Message"), { code: 10008 });
}

type FakeMessage = {
  id: string;
  author: { id: string };
  components?: unknown[];
  embeds: { title?: string | null }[];
  edit: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
};

function fakeMessage(id: string, overrides: Partial<FakeMessage> = {}): FakeMessage {
  return {
    id,
    author: { id: "user-1" },
    embeds: [],
    edit: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    ...overrides,
  };
}

function fakeChannel(options: {
  messages?: Map<string, FakeMessage>;
  fetchError?: Error;
  sendResult?: FakeMessage | null;
  sendError?: Error;
}) {
  const messages = options.messages ?? new Map<string, FakeMessage>();
  const send = vi.fn(async () => {
    if (options.sendError) throw options.sendError;
    return options.sendResult === undefined ? fakeMessage("sent-1") : options.sendResult;
  });
  return {
    type: ChannelType.GuildText,
    isTextBased: () => true,
    send,
    messages: {
      fetch: vi.fn(async (id: string) => {
        if (options.fetchError) throw options.fetchError;
        const message = messages.get(id);
        if (!message) throw missingMessageError();
        return message;
      }),
    },
    _messages: messages,
    _send: send,
  };
}

function fakeClient(channel: unknown): Client {
  return {
    user: { id: "bot-1" },
    channels: { fetch: vi.fn(async () => channel) },
  } as unknown as Client;
}

describe("createSpotifyCardOps edit classification", () => {
  it("returns ok when the tracked card edits successfully", async () => {
    const message = fakeMessage("msg-1");
    const channel = fakeChannel({ messages: new Map([["msg-1", message]]) });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    const result = await ops.editEmbed("user-1", "msg-1", { components: [] } as never);

    expect(result).toBe("ok");
    expect(message.edit).toHaveBeenCalledTimes(1);
  });

  it("returns missing when the fetch reports unknown message (10008)", async () => {
    const channel = fakeChannel({ fetchError: missingMessageError() });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.editEmbed("user-1", "gone", {} as never)).resolves.toBe("missing");
  });

  it("returns unknown for transient fetch failures", async () => {
    const channel = fakeChannel({ fetchError: new Error("ECONNRESET") });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.editEmbed("user-1", "msg-1", {} as never)).resolves.toBe("unknown");
  });

  it("returns missing when the edit itself reports unknown message", async () => {
    const message = fakeMessage("msg-1", {
      edit: vi.fn(async () => Promise.reject(missingMessageError())),
    });
    const channel = fakeChannel({ messages: new Map([["msg-1", message]]) });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.editEmbed("user-1", "msg-1", {} as never)).resolves.toBe("missing");
  });

  it("returns unknown when the edit fails transiently", async () => {
    const message = fakeMessage("msg-1", {
      edit: vi.fn(async () => Promise.reject(new Error("rate limited"))),
    });
    const channel = fakeChannel({ messages: new Map([["msg-1", message]]) });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.editEmbed("user-1", "msg-1", {} as never)).resolves.toBe("unknown");
  });

  it("returns unknown when the channel cannot be resolved", async () => {
    const client = {
      user: { id: "bot-1" },
      channels: { fetch: vi.fn(async () => null) },
    } as unknown as Client;
    const ops = createSpotifyCardOps(client, publicConfig);

    await expect(ops.editEmbed("user-1", "msg-1", {} as never)).resolves.toBe("unknown");
  });
});

describe("createSpotifyCardOps send classification", () => {
  const payload = { components: [] } as never;

  it("returns sent with the message id when the channel accepts the card", async () => {
    const channel = fakeChannel({});
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.sendEmbed("user-1", payload)).resolves.toEqual({
      kind: "sent",
      messageId: "sent-1",
    });
  });

  it("returns unsent when no target channel can be resolved", async () => {
    const client = {
      user: { id: "bot-1" },
      channels: { fetch: vi.fn(async () => null) },
    } as unknown as Client;
    const ops = createSpotifyCardOps(client, publicConfig);

    await expect(ops.sendEmbed("user-1", payload)).resolves.toEqual({ kind: "unsent" });
  });

  it("returns unknown when the send throws — the card may exist untracked", async () => {
    const channel = fakeChannel({ sendError: new Error("socket hangup") });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.sendEmbed("user-1", payload)).resolves.toEqual({ kind: "unknown" });
  });
});

describe("createSpotifyCardOps delete classification", () => {
  it("returns ok when the tracked card deletes successfully", async () => {
    const message = fakeMessage("msg-1");
    const channel = fakeChannel({ messages: new Map([["msg-1", message]]) });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.deleteEmbed("user-1", "msg-1")).resolves.toBe("ok");
    expect(message.delete).toHaveBeenCalledTimes(1);
  });

  it("returns missing when the fetch reports unknown message (10008)", async () => {
    const channel = fakeChannel({ fetchError: missingMessageError() });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.deleteEmbed("user-1", "gone")).resolves.toBe("missing");
  });

  it("returns unknown for transient fetch failures — the card may still exist", async () => {
    const channel = fakeChannel({ fetchError: new Error("ECONNRESET") });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.deleteEmbed("user-1", "msg-1")).resolves.toBe("unknown");
  });

  it("returns missing when the delete itself reports unknown message", async () => {
    const message = fakeMessage("msg-1", {
      delete: vi.fn(async () => Promise.reject(missingMessageError())),
    });
    const channel = fakeChannel({ messages: new Map([["msg-1", message]]) });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.deleteEmbed("user-1", "msg-1")).resolves.toBe("missing");
  });

  it("returns unknown when the delete fails transiently", async () => {
    const message = fakeMessage("msg-1", {
      delete: vi.fn(async () => Promise.reject(new Error("rate limited"))),
    });
    const channel = fakeChannel({ messages: new Map([["msg-1", message]]) });
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.deleteEmbed("user-1", "msg-1")).resolves.toBe("unknown");
  });

  it("returns unknown when the channel cannot be resolved", async () => {
    const client = {
      user: { id: "bot-1" },
      channels: { fetch: vi.fn(async () => null) },
    } as unknown as Client;
    const ops = createSpotifyCardOps(client, publicConfig);

    await expect(ops.deleteEmbed("user-1", "msg-1")).resolves.toBe("unknown");
  });
});

describe("sweepLegacyNowPlayingCards", () => {
  function sweepChannel(messages: FakeMessage[]) {
    const channel = {
      type: ChannelType.GuildText,
      isTextBased: () => true,
      send: vi.fn(),
      messages: {
        fetch: vi.fn(async () => ({
          values: () => messages[Symbol.iterator](),
        })),
      },
    };
    return fakeClient(channel);
  }

  it("deletes only the bot's own legacy now-playing embed cards", async () => {
    const legacyPlaying = fakeMessage("m1", {
      author: { id: "bot-1" },
      embeds: [{ title: "alice は今これを聴いています" }],
    });
    const legacyStopped = fakeMessage("m2", {
      author: { id: "bot-1" },
      embeds: [{ title: "bob は再生を停止しました" }],
    });
    const v2Card = fakeMessage("m3", { author: { id: "bot-1" }, embeds: [] });
    const unrelatedEmbed = fakeMessage("m4", {
      author: { id: "bot-1" },
      embeds: [{ title: "デプロイ通知" }],
    });
    const userMessage = fakeMessage("m5", {
      author: { id: "user-9" },
      embeds: [{ title: "alice は今これを聴いています" }],
    });
    const client = sweepChannel([
      legacyPlaying,
      legacyStopped,
      v2Card,
      unrelatedEmbed,
      userMessage,
    ]);

    const removed = await sweepLegacyNowPlayingCards(client, "chan-1");

    expect(removed).toBe(2);
    expect(legacyPlaying.delete).toHaveBeenCalledTimes(1);
    expect(legacyStopped.delete).toHaveBeenCalledTimes(1);
    expect(v2Card.delete).not.toHaveBeenCalled();
    expect(unrelatedEmbed.delete).not.toHaveBeenCalled();
    expect(userMessage.delete).not.toHaveBeenCalled();
  });

  it("returns 0 and touches nothing when the channel is unresolvable", async () => {
    const client = {
      user: { id: "bot-1" },
      channels: { fetch: vi.fn(async () => null) },
    } as unknown as Client;
    await expect(sweepLegacyNowPlayingCards(client, "chan-1")).resolves.toBe(0);
  });
});

describe("createSpotifyCardOps locateEmbed", () => {
  const NOT_BEFORE = 1_700_000_000_000;

  function cardComponents(displayName: string): unknown[] {
    return [
      { type: 10, content: `**${displayName}** は今これを聴いています` },
      { type: 10, content: "[**Song**](https://open.spotify.com/track/x)\nArtist" },
    ];
  }

  function locateChannel(messages: FakeMessage[]) {
    return {
      type: ChannelType.GuildText,
      isTextBased: () => true,
      send: vi.fn(),
      messages: {
        fetch: vi.fn(async () => ({
          values: () => messages[Symbol.iterator](),
        })),
      },
    };
  }

  it("finds a bot-authored V2 now-playing card for the listener", async () => {
    const orphan = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice"),
    });
    const channel = locateChannel([orphan]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", "alice", NOT_BEFORE)).resolves.toEqual({
      kind: "found",
      messageId: "m1",
    });
  });

  it("ignores other listeners' cards, user messages, and legacy embeds", async () => {
    const otherListener = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("bob"),
    });
    const userAuthored = fakeMessage("m2", {
      author: { id: "user-9" },
      components: cardComponents("alice"),
    });
    const legacyEmbed = fakeMessage("m3", {
      author: { id: "bot-1" },
      embeds: [{ title: "alice は今これを聴いています" }],
    });
    const channel = locateChannel([otherListener, userAuthored, legacyEmbed]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", "alice", NOT_BEFORE)).resolves.toEqual({
      kind: "absent",
    });
  });

  it("reports unknown without a time bound — absence cannot be proven", async () => {
    const channel = locateChannel([]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", "alice", undefined)).resolves.toEqual({
      kind: "unknown",
    });
  });

  it("reports unknown when the channel scan fails", async () => {
    const channel = {
      type: ChannelType.GuildText,
      isTextBased: () => true,
      send: vi.fn(),
      messages: {
        fetch: vi.fn(async () => Promise.reject(new Error("ECONNRESET"))),
      },
    };
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", "alice", NOT_BEFORE)).resolves.toEqual({
      kind: "unknown",
    });
  });

  it("reports unknown for an empty display name — cards cannot be discriminated", async () => {
    const orphan = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice"),
    });
    const channel = locateChannel([orphan]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", "", NOT_BEFORE)).resolves.toEqual({
      kind: "unknown",
    });
  });
});

describe("spotify unresolved send — fake Discord message set", () => {
  type FakeDiscordMessage = {
    id: string;
    author: { id: string };
    components: unknown[];
    embeds: unknown[];
    edit: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };

  /**
   * A fake Discord channel backed by a REAL message set: send() adds a
   * message, edit() mutates it, delete() removes it, and messages.fetch
   * serves both the single-id and bounded-collection forms — including
   * snowflake `after` filtering, so the reconciliation window is
   * exercised for real rather than mocked away.
   */
  function createFakeDiscord() {
    const messages = new Map<string, FakeDiscordMessage>();
    let increment = 0n;
    const nextId = () =>
      SnowflakeUtil.generate({ timestamp: Date.now(), increment: increment++ }).toString();

    const addMessage = (payload: { components?: unknown[]; embeds?: unknown[] }) => {
      const id = nextId();
      const message: FakeDiscordMessage = {
        id,
        author: { id: "bot-1" },
        components: payload.components ?? [],
        embeds: payload.embeds ?? [],
        edit: vi.fn(async (next: { components?: unknown[]; embeds?: unknown[] }) => {
          message.components = next.components ?? message.components;
          message.embeds = next.embeds ?? message.embeds;
          return {};
        }),
        delete: vi.fn(async () => {
          messages.delete(id);
        }),
      };
      messages.set(id, message);
      return message;
    };

    const channel = {
      type: ChannelType.GuildText,
      isTextBased: () => true,
      send: vi.fn(async (payload: { components?: unknown[]; embeds?: unknown[] }) =>
        addMessage(payload),
      ),
      messages: {
        fetch: vi.fn(async (arg: string | { limit?: number; after?: string }) => {
          if (typeof arg === "string") {
            const message = messages.get(arg);
            if (!message) throw missingMessageError();
            return message;
          }
          let list = [...messages.values()];
          if (arg.after) {
            const bound = BigInt(arg.after);
            list = list.filter((message) => BigInt(message.id) > bound);
          }
          list.sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
          const sliced = list.slice(0, arg.limit ?? 100);
          return { values: () => sliced[Symbol.iterator]() };
        }),
      },
    };
    const client = {
      user: { id: "bot-1" },
      channels: { fetch: vi.fn(async () => channel) },
    } as unknown as Client;
    return { client, channel, messages, addMessage };
  }

  function spotifyPresence() {
    return {
      userId: "user-1",
      guildId: "guild-1",
      displayName: "alice",
      activities: [
        {
          type: ActivityType.Listening,
          name: "Spotify",
          details: "Never Gonna Give You Up",
          state: "Rick Astley",
          syncId: "track-1",
          assets: null,
          timestamps: { start: 1_700_000_000_000, end: 1_700_000_180_000 },
        },
      ],
    };
  }

  function wireHandler(discord: ReturnType<typeof createFakeDiscord>) {
    const ops = createSpotifyCardOps(discord.client, publicConfig);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed: (userId, payload) => ops.sendEmbed(userId, payload),
      editEmbed: ops.editEmbed,
      deleteEmbed: ops.deleteEmbed,
      locateEmbed: ops.locateEmbed,
    });
    return { handler, store, ops };
  }

  it("create→response lost→stop deletes the real orphan; resume posts exactly one card", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    // Discord CREATES the card but the response is lost: sendEmbed
    // reports unknown while a real message exists in the channel.
    discord.channel.send.mockImplementationOnce(async (payload) => {
      discord.addMessage(payload);
      throw new Error("response lost");
    });
    await handler.onPresenceUpdate(spotifyPresence());
    expect(discord.messages.size).toBe(1);
    expect(store.get("user-1")?.sendUnknown).toBe(true);

    // Stop: reconciliation finds the real orphan and deletes it —
    // the message set ends EMPTY, nothing is left behind.
    await handler.stopFor("user-1", "ended");
    expect(discord.messages.size).toBe(0);
    expect(store.get("user-1")).toBeUndefined();

    // Resume posts a fresh card: the set holds exactly one message and
    // it is the tracked one.
    await handler.onPresenceUpdate(spotifyPresence());
    expect(discord.messages.size).toBe(1);
    const trackedId = [...discord.messages.keys()][0];
    expect(store.get("user-1")?.embedMessageId).toBe(trackedId);
  });

  it("create→response lost→stop with failed delete→resume adopts and edits the orphan in place", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    discord.channel.send.mockImplementationOnce(async (payload) => {
      discord.addMessage(payload);
      throw new Error("response lost");
    });
    await handler.onPresenceUpdate(spotifyPresence());
    const orphanId = [...discord.messages.keys()][0];
    expect(orphanId).toBeDefined();

    // Stop: the orphan is located, but its delete outcome is unknown —
    // the tombstone keeps the ADOPTED id, not just a flag.
    const orphan = discord.messages.get(orphanId as string);
    orphan?.delete.mockRejectedValueOnce(new Error("rate limited"));
    const stopped = await handler.stopFor("user-1", "ended");
    expect(stopped?.kind).toBe("removed");
    const tombstone = store.get("user-1");
    expect(tombstone?.stopping).toBe(true);
    expect(tombstone?.embedMessageId).toBe(orphanId);
    expect(tombstone?.sendUnknown).toBeUndefined();
    expect(discord.messages.size).toBe(1); // orphan still exists

    // Resume: the tracked (adopted) card is EDITED in place — the real
    // message set still holds exactly ONE message with the same id.
    await handler.onPresenceUpdate(spotifyPresence());
    expect(discord.messages.size).toBe(1);
    expect([...discord.messages.keys()][0]).toBe(orphanId);
    expect(orphan?.edit).toHaveBeenCalledTimes(1);
    const entry = store.get("user-1");
    expect(entry?.embedMessageId).toBe(orphanId);
    expect(entry?.stopping).toBeUndefined();
    expect(entry?.sendUnknown).toBeUndefined();
  });

  it("create→send rejected before reaching Discord→stop→resume posts exactly one card", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    // The send throws BEFORE any message is created: outcome unknown,
    // but the reconciliation scan will prove absence.
    discord.channel.send.mockRejectedValueOnce(new Error("socket hangup"));
    await handler.onPresenceUpdate(spotifyPresence());
    expect(discord.messages.size).toBe(0);
    expect(store.get("user-1")?.sendUnknown).toBe(true);

    // Stop: scan proves no orphan → entry released, nothing to delete.
    await handler.stopFor("user-1", "ended");
    expect(discord.messages.size).toBe(0);
    expect(store.get("user-1")).toBeUndefined();

    // Resume: safe resend — exactly one card exists afterwards.
    await handler.onPresenceUpdate(spotifyPresence());
    expect(discord.messages.size).toBe(1);
    expect(store.get("user-1")?.embedMessageId).toBe([...discord.messages.keys()][0]);
  });
});
