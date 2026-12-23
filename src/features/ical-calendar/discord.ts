import type { ChatInputCommandInteraction, Client, Interaction } from "discord.js";
import { SlashCommandBuilder } from "discord.js";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { MessageFlags } from "discord-api-types/v10";

import { COMPONENTS_V2_FLAG } from "../../lib/components/constants.js";
import { childFor, getRootLogger } from "../../lib/logger/index.js";
import {
  buildCalendarListPages,
  buildEventListComponents,
  CALENDAR_LIST_BUTTON_PREFIX,
  parseCalendarListButtonId,
} from "./format.js";
import type { CalendarService } from "./service.js";

const logger = childFor(getRootLogger(), "ical-calendar");

type ReplyPayload =
  | string
  | {
      components: APIMessageTopLevelComponent[];
      flags: number;
      allowedMentions: { parse: never[] };
    };

type ReplyableInteraction = {
  reply: (
    options: string | ({ content?: string; ephemeral?: boolean } & Partial<ReplyPayload & object>),
  ) => Promise<unknown>;
  isButton?: () => boolean;
  isChatInputCommand?: () => boolean;
  customId?: string;
  update?: (options: { components?: APIMessageTopLevelComponent[] }) => Promise<unknown>;
  options: {
    getSubcommand: (required?: boolean) => string;
    getString: (name: string, required?: boolean) => string | null;
  };
};

export type CalendarSlashCommand = {
  buildSlashCommand: () => ReturnType<SlashCommandBuilder["toJSON"]>;
  handleInteraction: (
    interaction: Pick<ChatInputCommandInteraction, "options" | "reply">,
    service: CalendarService,
  ) => Promise<ReplyPayload>;
  matches: (interaction: Interaction) => boolean;
};

const LIST_FLAGS = COMPONENTS_V2_FLAG | MessageFlags.Ephemeral;

function listPayload(
  service: CalendarService,
  page: number,
): Extract<ReplyPayload, { components: unknown }> {
  const events = service.listUpcomingEvents();
  return {
    components: buildEventListComponents(events, service.buildSourceNameMap(), page),
    flags: LIST_FLAGS,
    // External calendar strings must never ping mentions.
    allowedMentions: { parse: [] },
  };
}

export function createCalendarSlashCommand(): CalendarSlashCommand {
  const data = new SlashCommandBuilder()
    .setName("calendar")
    .setDescription("カレンダー連携")
    .addSubcommand((sub) => sub.setName("list").setDescription("直近のイベントを一覧表示します"))
    .addSubcommand((sub) =>
      sub
        .setName("show")
        .setDescription("指定 ID のイベント詳細を表示します")
        .addStringOption((option) =>
          option.setName("id").setDescription("イベント ID").setRequired(true),
        ),
    );

  return {
    buildSlashCommand: () => data.toJSON(),
    matches(interaction: Interaction): boolean {
      if (!interaction.isChatInputCommand?.()) {
        return false;
      }
      return interaction.commandName === "calendar";
    },
    async handleInteraction(interaction, service): Promise<ReplyPayload> {
      const sub = interaction.options.getSubcommand();

      if (sub === "list") {
        return listPayload(service, 0);
      }

      if (sub === "show") {
        const id = interaction.options.getString("id", true);
        const event = service.resolveEvent(id ?? "");
        if (!event) {
          return `イベント ${id} は見つかりませんでした。`;
        }
        return service.formatShow(event);
      }

      return "不明なサブコマンドです。";
    },
  };
}

export type DiscordCalendarBinder = {
  bind: () => void;
};

export function bindDiscordCalendarCommands(
  client: Client,
  service: CalendarService,
  command: CalendarSlashCommand = createCalendarSlashCommand(),
): DiscordCalendarBinder {
  return {
    bind() {
      client.on("interactionCreate", async (interaction) => {
        const replyable = interaction as unknown as ReplyableInteraction;
        try {
          // Prev/next page buttons on the ephemeral `/calendar list` reply.
          // Discord restricts component interactions on ephemeral messages
          // to the invoking user, so no extra ownership check is needed.
          if (replyable.isButton?.() === true && replyable.customId) {
            const parsed = parseCalendarListButtonId(replyable.customId);
            if (!parsed || !replyable.customId.startsWith(CALENDAR_LIST_BUTTON_PREFIX)) {
              return;
            }
            const events = service.listUpcomingEvents();
            if (events.length === 0) {
              await replyable.update?.({ components: [] });
              return;
            }
            // The custom_id already encodes the target page; clamp it so a
            // stale button can never render an out-of-range page. Page
            // count comes from the same planner that renders the pages so
            // budget-split pages are counted correctly.
            const pages = buildCalendarListPages(events, service.buildSourceNameMap());
            const target = Math.min(Math.max(0, parsed.page), pages.length - 1);
            await replyable.update?.({ components: pages[target] ?? [] });
            return;
          }

          if (!command.matches(interaction)) {
            return;
          }
          const payload = await command.handleInteraction(
            interaction as unknown as Pick<ChatInputCommandInteraction, "options" | "reply">,
            service,
          );
          if (typeof payload === "string") {
            await replyable.reply({ content: payload, ephemeral: true });
            return;
          }
          await replyable.reply({
            components: payload.components,
            flags: payload.flags,
            allowedMentions: payload.allowedMentions,
          });
        } catch (error) {
          logger.error({ err: error }, "failed to handle interaction");
        }
      });
    },
  };
}
