import type { Client } from "discord.js";
import { ActivityType, ChannelType, SnowflakeUtil } from "discord.js";
import { describe, expect, it, vi } from "vitest";

import type { SpotifyConfig } from "../../src/features/spotify/config.js";
import { cardTokenDisplayContent } from "../../src/features/spotify/formatter.js";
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
  const TOKEN = "np1-user-1-attempt-1";

  function cardComponents(displayName: string, token: string | null): unknown[] {
    return [
      { type: 10, content: `**${displayName}** は今これを聴いています` },
      ...(token === null ? [] : [{ type: 10, content: cardTokenDisplayContent(token) }]),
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

  it("finds a bot-authored card carrying the send attempt's token", async () => {
    const orphan = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice", TOKEN),
    });
    const channel = locateChannel([orphan]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "found",
      messageId: "m1",
    });
  });

  it("matches the token regardless of display name — renames cannot lose the card", async () => {
    // The orphan was sent while the listener was "alice"; the entry now
    // reports "alice-renamed". Identity comes from the token alone.
    const orphan = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice", TOKEN),
    });
    const channel = locateChannel([orphan]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "found",
      messageId: "m1",
    });
  });

  it("ignores other listeners' cards even with identical or partial display names", async () => {
    // Same display name, different token — must NOT be adopted.
    const sameName = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice", "np1-user-2-attempt-9"),
    });
    // Name containing ours as a substring — the old partial-match bug.
    const partialName = fakeMessage("m2", {
      author: { id: "bot-1" },
      components: cardComponents("alice-the-great", "np1-user-3-attempt-4"),
    });
    // Our name as substring of theirs.
    const superstring = fakeMessage("m3", {
      author: { id: "bot-1" },
      components: cardComponents("ali", "np1-user-4-attempt-7"),
    });
    // A now-playing card with NO token at all (pre-token format).
    const tokenless = fakeMessage("m4", {
      author: { id: "bot-1" },
      components: cardComponents("alice", null),
    });
    const userAuthored = fakeMessage("m5", {
      author: { id: "user-9" },
      components: cardComponents("alice", TOKEN),
    });
    const channel = locateChannel([sameName, partialName, superstring, tokenless, userAuthored]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "absent",
    });
  });

  it("rejects the token appearing inside arbitrary text — only the dedicated component counts", async () => {
    // Full token string inside the heading and body text, but the
    // dedicated slot carries a DIFFERENT token.
    const embedded = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: [
        { type: 10, content: `**alice** は今これを聴いています ${TOKEN}` },
        { type: 10, content: cardTokenDisplayContent("np1-user-9-other") },
        { type: 10, content: `song called ${TOKEN}` },
      ],
    });
    // Exact token text but at the WRONG position (index 0, no dedicated slot).
    const wrongPosition = fakeMessage("m2", {
      author: { id: "bot-1" },
      components: [
        { type: 10, content: cardTokenDisplayContent(TOKEN) },
        { type: 10, content: "**alice** は今これを聴いています" },
      ],
    });
    // Exact token text nested inside a section — not a top-level component.
    const nested = fakeMessage("m3", {
      author: { id: "bot-1" },
      components: [
        { type: 10, content: "**alice** は今これを聴いています" },
        {
          type: 9,
          components: [{ type: 10, content: cardTokenDisplayContent(TOKEN) }],
        },
        { type: 10, content: "body" },
      ],
    });
    const channel = locateChannel([embedded, wrongPosition, nested]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "absent",
    });
  });

  it("rejects prefix/suffix variants of the dedicated token line", async () => {
    const prefixed = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: [
        { type: 10, content: "**alice** は今これを聴いています" },
        { type: 10, content: `-# x${TOKEN}` },
        { type: 10, content: "body" },
      ],
    });
    const suffixed = fakeMessage("m2", {
      author: { id: "bot-1" },
      components: [
        { type: 10, content: "**alice** は今これを聴いています" },
        { type: 10, content: `${cardTokenDisplayContent(TOKEN)} tail` },
        { type: 10, content: "body" },
      ],
    });
    const bareToken = fakeMessage("m3", {
      author: { id: "bot-1" },
      components: [
        { type: 10, content: "**alice** は今これを聴いています" },
        { type: 10, content: TOKEN },
        { type: 10, content: "body" },
      ],
    });
    const channel = locateChannel([prefixed, suffixed, bareToken]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "absent",
    });
  });

  it("reports unknown when the scan hits the fetch limit — uniqueness cannot be proven", async () => {
    // Exactly LOCATE_MESSAGE_LIMIT messages: the window may be truncated,
    // so even a single token match is not proven unique → unknown, and
    // absence is equally unprovable.
    const filler = Array.from({ length: 100 }, (_, i) =>
      fakeMessage(`f${i}`, { author: { id: "bot-1" }, components: [] }),
    );
    const withMatch = [
      ...filler.slice(0, 99),
      fakeMessage("m-hit", {
        author: { id: "bot-1" },
        components: cardComponents("alice", TOKEN),
      }),
    ];
    const opsHit = createSpotifyCardOps(fakeClient(locateChannel(withMatch)), publicConfig);
    await expect(opsHit.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "unknown",
    });

    const opsNone = createSpotifyCardOps(fakeClient(locateChannel(filler)), publicConfig);
    await expect(opsNone.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "unknown",
    });
  });

  it("reports unknown when multiple messages claim the same token — ambiguous", async () => {
    const first = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice", TOKEN),
    });
    const second = fakeMessage("m2", {
      author: { id: "bot-1" },
      components: cardComponents("alice", TOKEN),
    });
    const channel = locateChannel([first, second]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "unknown",
    });
  });

  it("reports unknown without a time bound — absence cannot be proven", async () => {
    const channel = locateChannel([]);
    const ops = createSpotifyCardOps(fakeClient(channel), publicConfig);

    await expect(ops.locateEmbed("user-1", TOKEN, undefined)).resolves.toEqual({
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

    await expect(ops.locateEmbed("user-1", TOKEN, NOT_BEFORE)).resolves.toEqual({
      kind: "unknown",
    });
  });

  it("reports unknown for an empty token — identity cannot be proven", async () => {
    const orphan = fakeMessage("m1", {
      author: { id: "bot-1" },
      components: cardComponents("alice", TOKEN),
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

  function spotifyPresence(overrides: { displayName?: string; noTrack?: boolean } = {}) {
    return {
      userId: "user-1",
      guildId: "guild-1",
      displayName: overrides.displayName ?? "alice",
      activities: overrides.noTrack
        ? [{ type: ActivityType.Playing, name: "VS Code" }]
        : [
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

  /** A bot-authored now-playing card for ANOTHER listener, in the real component shape. */
  function otherListenerCard(displayName: string, token: string): unknown[] {
    return [
      { type: 10, content: `**${displayName}** は今これを聴いています` },
      { type: 10, content: cardTokenDisplayContent(token) },
      { type: 10, content: "[**Their Song**](https://open.spotify.com/track/y)\nTheir Artist" },
    ];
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

  it("shared channel: decoy cards with same/partial names are never adopted, edited, or deleted", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    // Other listeners' live cards occupy the same public channel —
    // including one with the IDENTICAL display name and one whose name
    // contains ours as a substring. Under name-based matching the first
    // would have been adopted and deleted as "ours".
    const decoys = [
      discord.addMessage({
        components: otherListenerCard("alice", "np1-user-2-other-1"),
      }),
      discord.addMessage({
        components: otherListenerCard("alice-the-great", "np1-user-3-other-2"),
      }),
      discord.addMessage({
        components: otherListenerCard("bob", "np1-user-4-other-3"),
      }),
    ];
    const decoySnapshot = decoys.map((m) => ({
      id: m.id,
      components: JSON.stringify(m.components),
    }));

    // Our send creates a real orphan but the response is lost.
    discord.channel.send.mockImplementationOnce(async (payload) => {
      discord.addMessage(payload);
      throw new Error("response lost");
    });
    await handler.onPresenceUpdate(spotifyPresence());
    expect(discord.messages.size).toBe(4);

    // Stop: reconciliation must delete ONLY our token-bearing orphan.
    await handler.stopFor("user-1", "ended");
    expect(discord.messages.size).toBe(3);
    expect(store.get("user-1")).toBeUndefined();
    for (const decoy of decoys) {
      expect(decoy.delete).not.toHaveBeenCalled();
      expect(decoy.edit).not.toHaveBeenCalled();
      expect(discord.messages.get(decoy.id)).toBeDefined();
      expect(JSON.stringify(discord.messages.get(decoy.id)?.components)).toBe(
        decoySnapshot.find((s) => s.id === decoy.id)?.components,
      );
    }
  });

  it("token text inside other messages is never adopted — only the dedicated component matches", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    // Our send creates a real orphan but the response is lost.
    discord.channel.send.mockImplementationOnce(async (payload) => {
      discord.addMessage(payload);
      throw new Error("response lost");
    });
    await handler.onPresenceUpdate(spotifyPresence());
    const orphan = [...discord.messages.values()][0] as FakeDiscordMessage;
    // Recover the raw token our card carries (dedicated slot content).
    const tokenLine = (orphan.components[1] as { content: string }).content;
    const rawToken = tokenLine.replace(/^-# /, "");

    // Adversarial bot-authored messages that merely CONTAIN the token
    // string — none may be adopted, edited, or deleted.
    const decoys = [
      // Another listener's card whose track title IS our token string.
      discord.addMessage({
        components: [
          { type: 10, content: "**carol** は今これを聴いています" },
          { type: 10, content: cardTokenDisplayContent("np1-user-7-theirs") },
          { type: 10, content: `**${rawToken}**\nSome Artist` },
        ],
      }),
      // A non-card bot message (announce-style) quoting the token.
      discord.addMessage({
        components: [{ type: 10, content: `定期告知: ${rawToken} をお知らせします` }],
      }),
      // Exact dedicated-line content but at the WRONG top-level index.
      discord.addMessage({
        components: [
          { type: 10, content: tokenLine },
          { type: 10, content: "not a card" },
        ],
      }),
      // Token with surrounding characters in the dedicated slot.
      discord.addMessage({
        components: [
          { type: 10, content: "**dave** は今これを聴いています" },
          { type: 10, content: `-# prefix-${rawToken}-suffix` },
          { type: 10, content: "body" },
        ],
      }),
    ];
    const decoyIds = new Set(decoys.map((m) => m.id));

    // Stop: only the real orphan (dedicated component, exact content,
    // correct position) may be deleted.
    await handler.stopFor("user-1", "ended");
    expect(store.get("user-1")).toBeUndefined();
    expect(discord.messages.size).toBe(decoys.length);
    for (const id of decoyIds) {
      expect(discord.messages.has(id)).toBe(true);
    }
    for (const decoy of decoys) {
      expect(decoy.delete).not.toHaveBeenCalled();
      expect(decoy.edit).not.toHaveBeenCalled();
    }
    expect(discord.messages.has(orphan.id)).toBe(false);
  });

  it("rename cannot lose the orphan: reconciliation matches the token, not the display name", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    discord.channel.send.mockImplementationOnce(async (payload) => {
      discord.addMessage(payload);
      throw new Error("response lost");
    });
    await handler.onPresenceUpdate(spotifyPresence()); // card says "alice"
    const orphanId = [...discord.messages.keys()][0] as string;

    // The listener renames before playback ends: the entry now reports
    // "alice-renamed" while the orphan still says "alice". Name-based
    // matching would report absent and leave the orphan behind.
    await handler.onPresenceUpdate(
      spotifyPresence({ displayName: "alice-renamed", noTrack: true }),
    );
    expect(discord.messages.size).toBe(0);
    expect(discord.messages.has(orphanId)).toBe(false);
    expect(store.get("user-1")).toBeUndefined();
  });

  it("ambiguous token match stays suppressed — no adopt, no delete, no resend", async () => {
    const discord = createFakeDiscord();
    const { handler, store } = wireHandler(discord);

    discord.channel.send.mockImplementationOnce(async (payload) => {
      discord.addMessage(payload);
      throw new Error("response lost");
    });
    await handler.onPresenceUpdate(spotifyPresence());
    const orphan = [...discord.messages.values()][0] as FakeDiscordMessage;

    // A second bot message claims the SAME token — the scan can no
    // longer prove which message is the orphan, so it must stay unknown.
    discord.addMessage({ components: orphan.components });
    expect(discord.messages.size).toBe(2);

    const stopped = await handler.stopFor("user-1", "ended");
    expect(stopped?.kind).toBe("removed");
    if (stopped?.kind === "removed") {
      expect(stopped.cleanupPending).toBe(true);
    }
    // Nothing was deleted or adopted: both messages survive untouched.
    expect(discord.messages.size).toBe(2);
    const tombstone = store.get("user-1");
    expect(tombstone?.stopping).toBe(true);
    expect(tombstone?.sendUnknown).toBe(true);
    expect(tombstone?.embedMessageId).toBeNull();
    for (const message of discord.messages.values()) {
      expect(message.delete).not.toHaveBeenCalled();
      expect(message.edit).not.toHaveBeenCalled();
    }
  });
});
