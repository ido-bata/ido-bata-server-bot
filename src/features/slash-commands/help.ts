import { SlashCommandBuilder } from "discord.js";

import { buildCollapsiblePages, replyV2Pages, type V2Section } from "../../lib/components/reply.js";
import type { SlashCommandDefinition } from "./types.js";

const CATEGORY_ORDER = ["work", "server", "schedule", "other"] as const;
type HelpCategory = (typeof CATEGORY_ORDER)[number];

const CATEGORY_LABELS: Record<HelpCategory, string> = {
  work: "学習・作業",
  server: "サーバー参加",
  schedule: "予定",
  other: "その他",
};

/**
 * Feature classification for the guild-registered command list. Commands
 * absent from this table — including ones registered by future features —
 * fall through to `other` so `/help` never hides a registered command.
 */
const COMMAND_CATEGORIES: Record<string, HelpCategory> = {
  timekeeper: "work",
  role: "server",
  calendar: "schedule",
  birthday: "schedule",
};

function categoryOf(commandName: string): HelpCategory {
  return COMMAND_CATEGORIES[commandName] ?? "other";
}

export const helpCommand: SlashCommandDefinition = {
  name: "help",
  description: "Lists the slash commands available in this guild.",
  buildPayload: () =>
    new SlashCommandBuilder()
      .setName("help")
      .setDescription("Lists the slash commands available in this guild."),
  execute: async ({ interaction }) => {
    // `interaction.client.application.commands.cache` only mirrors globally
    // registered commands and is not guaranteed to be hydrated after we PUT to
    // `Routes.applicationGuildCommands(...)`. Fetch the guild-scoped manager
    // explicitly so the list reflects what was actually registered to this
    // guild.
    const commands = interaction.guild ? await interaction.guild.commands.fetch() : new Map();

    const byCategory = new Map<HelpCategory, { name: string; description: string }[]>();
    for (const command of commands.values()) {
      const category = categoryOf(command.name);
      const list = byCategory.get(category) ?? [];
      list.push({ name: command.name, description: command.description });
      byCategory.set(category, list);
    }

    const sections: V2Section[] = [];
    for (const category of CATEGORY_ORDER) {
      const entries = byCategory.get(category);
      if (!entries || entries.length === 0) {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      sections.push({
        label: CATEGORY_LABELS[category],
        description: `${entries.length} commands`,
        text: entries.map((entry) => `- \`/${entry.name}\` — ${entry.description}`).join("\n"),
      });
    }

    const header =
      sections.length > 0
        ? "**Slash commands** (guild-registered)"
        : "No slash commands are registered yet.";
    const pages = buildCollapsiblePages(header, sections);
    await replyV2Pages(interaction, pages, { ephemeral: true });
  },
};
