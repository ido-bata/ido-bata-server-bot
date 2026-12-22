import type { Client } from "discord.js";
import { ChannelType } from "discord.js";
import { describe, expect, it, vi } from "vitest";

import type { SpotifyConfig } from "../../src/features/spotify/config.js";
import {
  createSpotifyCardOps,
  sweepLegacyNowPlayingCards,
} from "../../src/features/spotify/service.js";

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
