import { InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";

import type { SlashCommandDefinition } from "../slash-commands/types.js";
import { buildAnnounceModal } from "./modal.js";
import type { AnnounceAccessCheck } from "./permissions.js";

export type AnnounceCommandDeps = {
  checkAccess?: AnnounceAccessCheck;
};

/**
 * `/announce` — guild-only announcement composer. Opens the title/body/
 * color modal; the modal submit handler (features/announce/handler.ts)
 * owns everything after that. ManageMessages is enforced both here and
 * again when the preview is confirmed, so a revoked permission cannot
 * post through a stale preview.
 */
export const announceCommand: SlashCommandDefinition = {
  name: "announce",
  description: "Create an accent-colored announcement in this channel.",
  buildPayload: () =>
    new SlashCommandBuilder()
      .setName("announce")
      .setDescription("Create an accent-colored announcement in this channel.")
      .setContexts(InteractionContextType.Guild) as SlashCommandBuilder,
  execute: async ({ interaction }, deps) => {
    const inGuild =
      (typeof interaction.inGuild === "function"
        ? interaction.inGuild()
        : interaction.guild !== null) && interaction.guild !== null;
    if (!inGuild) {
      await interaction.reply({
        content: "このコマンドはサーバー内でのみ使用できます。",
        ephemeral: true,
      });
      return;
    }
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages) !== true) {
      await interaction.reply({
        content: "告知の作成には Manage Messages 権限が必要です。",
        ephemeral: true,
      });
      return;
    }
    // Fresh effective-permission resolution at command start: the
    // interaction bitfield above is only a fast gate — channel/thread
    // overwrites, private-thread membership, and the bot's own posting
    // rights are verified through the shared /anon permission pipeline.
    // The confirm step re-runs the same check before the public send.
    const checkAccess = (deps as AnnounceCommandDeps | undefined)?.checkAccess;
    if (checkAccess && interaction.guildId && interaction.channelId) {
      const access = await checkAccess({
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        userId: interaction.user.id,
      });
      if (!access.ok) {
        await interaction.reply({ content: access.reason, ephemeral: true });
        return;
      }
    }
    await interaction.showModal(buildAnnounceModal() as never);
  },
};
