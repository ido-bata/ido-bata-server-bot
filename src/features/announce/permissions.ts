import type { Client } from "discord.js";
import { PermissionFlagsBits } from "discord.js";

import { createDiscordAnonAdapters } from "../anonymous-chat/discord.js";
import {
  canPostWith,
  isPrivateThread,
  isThreadChannel,
  resolveEffectivePermissions,
} from "../anonymous-chat/permissions.js";

/**
 * Posting-access check for `/announce`, built on the SAME effective-
 * permission pipeline as `/anon` (`anonymous-chat/permissions.ts`):
 * role → @everyone → role overwrite → member overwrite, with threads
 * inheriting the parent channel's overwrites and private threads gated
 * by membership. No announce-specific permission branches exist — this
 * module only orchestrates the shared primitives against fresh fetches.
 */
export type AnnounceAccessCheckInput = {
  guildId: string;
  channelId: string;
  userId: string;
};

export type AnnounceAccessCheckResult = { ok: true } | { ok: false; reason: string };

export type AnnounceAccessCheck = (
  input: AnnounceAccessCheckInput,
) => Promise<AnnounceAccessCheckResult>;

const deny = (reason: string): AnnounceAccessCheckResult => ({ ok: false, reason });

/**
 * Verify, at command start and again at post-confirm time, that:
 * - the executor can post a normal message in the target guild
 *   channel/thread (ViewChannel + SendMessages / SendMessagesInThreads,
 *   private-thread membership included),
 * - the executor still holds ManageMessages, and
 * - the bot can post in the same location.
 *
 * Every lookup is force-fresh via the shared discord.js adapters so a
 * revoked permission cannot slip through cached overwrites.
 */
export function createAnnounceAccessChecker(client: Client): AnnounceAccessCheck {
  const adapters = createDiscordAnonAdapters(client);

  return async ({ guildId, channelId, userId }) => {
    const channel = await adapters.fetchChannel(channelId);
    if (!channel || channel.guildId !== guildId || !channel.isTextBased()) {
      return deny("投稿先チャンネルを確認できませんでした。");
    }
    if (isThreadChannel(channel) && channel.locked !== false) {
      return deny("このスレッドはロックされているため投稿できません。");
    }

    const guild = await adapters.fetchGuild(guildId);
    if (!guild) {
      return deny("サーバー情報を確認できませんでした。");
    }
    const member = await adapters.fetchMember(guild, userId);
    if (!member) {
      return deny("投稿者の権限を確認できませんでした。");
    }
    const memberBits = await resolveEffectivePermissions({
      channel,
      member,
      guild,
      fetchChannel: adapters.fetchChannel,
    });
    if (!memberBits) {
      return deny("投稿者の権限を確認できませんでした。");
    }
    if (!memberBits.has(PermissionFlagsBits.ManageMessages)) {
      return deny("告知の作成には Manage Messages 権限が必要です。");
    }
    if (!canPostWith(channel, memberBits)) {
      return deny("このチャンネルに通常メッセージを投稿する権限がありません。");
    }
    if (
      isPrivateThread(channel) &&
      !memberBits.has(PermissionFlagsBits.ManageThreads) &&
      !(await adapters.isThreadMember(channel, userId))
    ) {
      return deny("このプライベートスレッドに投稿する権限がありません。");
    }

    const botMember = await adapters.fetchBotMember(guild);
    if (!botMember) {
      return deny("Bot の権限を確認できませんでした。");
    }
    const botBits = await resolveEffectivePermissions({
      channel,
      member: botMember,
      guild,
      fetchChannel: adapters.fetchChannel,
    });
    if (!botBits || !canPostWith(channel, botBits)) {
      return deny("Bot にこのチャンネルへの投稿権限がありません。");
    }
    return { ok: true };
  };
}
