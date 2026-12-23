import type { Client } from "discord.js";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";

import { createAnnounceAccessChecker } from "../../src/features/announce/permissions.js";

const VIEW = PermissionFlagsBits.ViewChannel;
const SEND = PermissionFlagsBits.SendMessages;
const SEND_THREADS = PermissionFlagsBits.SendMessagesInThreads;
const MANAGE_MSGS = PermissionFlagsBits.ManageMessages;

function bits(...flags: bigint[]) {
  return {
    has: (bit: bigint) => flags.includes(bit),
    bitfield: flags.reduce((acc, f) => acc | f, 0n),
  };
}

function member(id: string) {
  return {
    id,
    // Non-admin member: resolveEffectivePermissions falls through to
    // channel.permissionsFor for the actual bits.
    permissions: { has: () => false },
    roles: { cache: { has: () => false } },
    communicationDisabledUntilTimestamp: null,
  };
}

function channelFake(options: {
  id?: string;
  type?: number;
  permissionBits: bigint[];
  botPermissionBits?: bigint[];
  parentId?: string | null;
  locked?: boolean | null;
  threadMember?: boolean;
}) {
  return {
    id: options.id ?? "c1",
    guildId: "g1",
    type: options.type ?? ChannelType.GuildText,
    parentId: options.parentId ?? null,
    parent: null,
    locked: options.locked ?? null,
    archived: false,
    isTextBased: () => true,
    permissionsFor: (subject?: { id?: string } | null) =>
      bits(
        ...(subject?.id === "bot"
          ? (options.botPermissionBits ?? options.permissionBits)
          : options.permissionBits),
      ),
    send: vi.fn(async () => ({})),
    members: {
      fetch: vi.fn(async () => {
        if (options.threadMember === false) throw new Error("not a member");
        return {};
      }),
    },
  };
}

function fakeClient(options: { channel: unknown; parent?: unknown }) {
  const memberObj = member("u1");
  const botObj = member("bot");
  const guild = {
    id: "g1",
    ownerId: "owner1",
    members: {
      fetch: vi.fn(async () => memberObj),
      fetchMe: vi.fn(async () => botObj),
    },
  };
  const channels = new Map<string, unknown>([["c1", options.channel]]);
  if (options.parent) channels.set("p1", options.parent);
  return {
    client: {
      channels: { fetch: vi.fn(async (id: string) => channels.get(id) ?? null) },
      guilds: { fetch: vi.fn(async () => guild) },
    } as unknown as Client,
    memberObj,
    botObj,
  };
}

const INPUT = { guildId: "g1", channelId: "c1", userId: "u1" };

describe("createAnnounceAccessChecker", () => {
  it("allows when executor and bot can both post with ManageMessages", async () => {
    const { client } = fakeClient({
      channel: channelFake({ permissionBits: [VIEW, SEND, MANAGE_MSGS] }),
    });
    const check = createAnnounceAccessChecker(client);
    await expect(check(INPUT)).resolves.toEqual({ ok: true });
  });

  it("denies when the executor lacks normal posting rights", async () => {
    const { client } = fakeClient({
      channel: channelFake({ permissionBits: [VIEW, MANAGE_MSGS] }),
    });
    const check = createAnnounceAccessChecker(client);
    const result = await check(INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("通常メッセージ");
  });

  it("denies when the executor lacks ManageMessages even if posting is allowed", async () => {
    const { client } = fakeClient({
      channel: channelFake({ permissionBits: [VIEW, SEND] }),
    });
    const check = createAnnounceAccessChecker(client);
    const result = await check(INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("Manage Messages");
  });

  it("denies when the bot cannot post", async () => {
    const { client } = fakeClient({
      channel: channelFake({
        permissionBits: [VIEW, SEND, MANAGE_MSGS],
        botPermissionBits: [VIEW],
      }),
    });
    const check = createAnnounceAccessChecker(client);
    const result = await check(INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("Bot");
  });

  it("denies a locked thread before any permission resolution", async () => {
    const { client } = fakeClient({
      channel: channelFake({
        type: ChannelType.PublicThread,
        parentId: "p1",
        locked: true,
        permissionBits: [VIEW, SEND_THREADS, MANAGE_MSGS],
      }),
      parent: channelFake({ id: "p1", permissionBits: [VIEW, SEND, SEND_THREADS, MANAGE_MSGS] }),
    });
    const check = createAnnounceAccessChecker(client);
    const result = await check(INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("ロック");
  });

  it("resolves thread permissions through the parent channel", async () => {
    const { client } = fakeClient({
      channel: channelFake({
        type: ChannelType.PublicThread,
        parentId: "p1",
        locked: false,
        permissionBits: [VIEW, SEND_THREADS, MANAGE_MSGS],
      }),
      parent: channelFake({ id: "p1", permissionBits: [VIEW, SEND, SEND_THREADS, MANAGE_MSGS] }),
    });
    const check = createAnnounceAccessChecker(client);
    await expect(check(INPUT)).resolves.toEqual({ ok: true });
  });

  it("denies a private thread for non-members without ManageThreads", async () => {
    const { client } = fakeClient({
      channel: channelFake({
        type: ChannelType.PrivateThread,
        parentId: "p1",
        locked: false,
        threadMember: false,
        permissionBits: [VIEW, SEND_THREADS, MANAGE_MSGS],
      }),
      parent: channelFake({ id: "p1", permissionBits: [VIEW, SEND, SEND_THREADS, MANAGE_MSGS] }),
    });
    const check = createAnnounceAccessChecker(client);
    const result = await check(INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("プライベートスレッド");
  });

  it("allows a private thread for members", async () => {
    const { client } = fakeClient({
      channel: channelFake({
        type: ChannelType.PrivateThread,
        parentId: "p1",
        locked: false,
        threadMember: true,
        permissionBits: [VIEW, SEND_THREADS, MANAGE_MSGS],
      }),
      parent: channelFake({ id: "p1", permissionBits: [VIEW, SEND, SEND_THREADS, MANAGE_MSGS] }),
    });
    const check = createAnnounceAccessChecker(client);
    await expect(check(INPUT)).resolves.toEqual({ ok: true });
  });

  it("denies when the channel cannot be fetched", async () => {
    const client = {
      channels: { fetch: vi.fn(async () => null) },
      guilds: { fetch: vi.fn(async () => null) },
    } as unknown as Client;
    const check = createAnnounceAccessChecker(client);
    const result = await check(INPUT);
    expect(result.ok).toBe(false);
  });
});
