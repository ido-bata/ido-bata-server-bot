import type { Client } from "discord.js";
import { Events, PermissionsBitField } from "discord.js";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { MessageFlags } from "discord-api-types/v10";

import {
  type MenuActionItemInteraction,
  menuActionItemDispatcher,
} from "../../lib/components/menu-action.js";
import { getTimekeeperSessionSnapshot } from "../timekeeper/service.js";
import {
  hasPanelModeratorAccess,
  parsePanelMenuCustomId,
  TIMEKEEPER_PANEL_PREFIX,
} from "./panel.js";
import {
  TimekeeperCommandError,
  type TimekeeperCommandsDependencies,
  type TimekeeperSubcommandName,
  timekeeperNext,
  timekeeperSubcommandHandlers,
} from "./subcommands.js";

/**
 * Structural type covering everything the dispatcher needs from a Discord
 * chat-input interaction. Kept narrow so tests can construct fakes
 * without touching the real Client. The real `ChatInputCommandInteraction`
 * from `discord.js` satisfies this shape verbatim.
 */
type TimekeeperReplyOptions = {
  content?: string;
  components?: readonly APIMessageTopLevelComponent[];
  embeds?: readonly unknown[];
  flags?: number;
  ephemeral?: boolean;
};

type TimekeeperChatInputInteraction = {
  isChatInputCommand: () => boolean;
  isRepliable: () => boolean;
  commandName: string;
  options: {
    getSubcommand: (required: boolean) => string;
  };
  memberPermissions: { has: (flag: bigint) => boolean } | null;
  user: { id: string };
  reply: (options: TimekeeperReplyOptions) => Promise<unknown>;
};

type TimekeeperHandlerDependencies = {
  /**
   * Build the command-time dependency bundle (moderator role gate, etc.).
   * Defaults to a permission-bit check on the interaction itself; callers
   * that have configured a real moderator role should pass a closure that
   * inspects the member's role cache.
   */
  buildDependencies?: (
    interaction: TimekeeperChatInputInteraction,
  ) => TimekeeperCommandsDependencies;
};

type InteractionResolve = (raw: unknown) => TimekeeperChatInputInteraction | null;

const TIMEKEEPER_COMMAND_NAME = "timekeeper";

export function createTimekeeperCommandHandler(deps: TimekeeperHandlerDependencies = {}) {
  async function dispatch(rawInteraction: unknown, resolve: InteractionResolve): Promise<void> {
    const interaction = resolve(rawInteraction);
    if (!interaction) {
      return;
    }

    if (!interaction.isChatInputCommand() || interaction.commandName !== TIMEKEEPER_COMMAND_NAME) {
      return;
    }

    const subcommand = interaction.options.getSubcommand(false) as TimekeeperSubcommandName;
    const handler = timekeeperSubcommandHandlers[subcommand];

    if (!handler) {
      if (interaction.isRepliable()) {
        await interaction.reply({
          content: `unknown subcommand: ${subcommand}`,
          ephemeral: true,
        });
      }
      return;
    }

    const commandDeps = deps.buildDependencies?.(interaction) ?? defaultDependencies(interaction);
    try {
      const result = handler(commandDeps);
      if (interaction.isRepliable()) {
        await interaction.reply(result);
      }
    } catch (error: unknown) {
      if (interaction.isRepliable()) {
        await interaction.reply(errorToReply(error));
      }
    }
  }

  return {
    commandName: TIMEKEEPER_COMMAND_NAME,
    handleInteraction: async (raw: unknown, customResolve?: InteractionResolve) => {
      const resolve: InteractionResolve =
        customResolve ?? ((value: unknown) => value as TimekeeperChatInputInteraction | null);
      await dispatch(raw, resolve);
    },
  };
}

/**
 * Default permission gate: when no moderator role is configured in
 * `config.ts`, gate on the `Administrator` permission bit. When a real
 * role is configured, the composition root must install a
 * `buildDependencies` that fetches the member's role cache.
 */
function defaultDependencies(
  interaction: TimekeeperChatInputInteraction,
): TimekeeperCommandsDependencies {
  const isAdmin =
    interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator) ?? false;
  return {
    moderatorRoleId: "",
    hasModeratorRole: isAdmin,
  };
}

function errorToReply(error: unknown): { content: string; ephemeral: true } {
  if (error instanceof TimekeeperCommandError) {
    return { content: error.message, ephemeral: true };
  }
  if (error instanceof Error) {
    return { content: error.message, ephemeral: true };
  }
  return { content: "internal error", ephemeral: true };
}

// ---------------------------------------------------------------------------
// Session panel overflow menu (component_type: 26 interactions)
// ---------------------------------------------------------------------------

/**
 * Dependencies for the panel menu handler. Same injection seams as the
 * slash subcommands, minus `hasModeratorRole` — the gate is re-evaluated
 * from the raw interaction member on every click.
 */
export type TimekeeperPanelMenuDependencies = Omit<
  TimekeeperCommandsDependencies,
  "hasModeratorRole" | "moderatorRoleId"
> & {
  moderatorRoleId?: string;
};

/**
 * Rapid repeat clicks on 「次のフェーズへ」 must not skip multiple phases:
 * a second skip for the same session inside this window is ignored. The
 * window only has to cover Discord's interaction delivery jitter, not a
 * human double-click interval.
 */
const SKIP_DEDUP_WINDOW_MS = 3_000;
const SEEN_INTERACTION_LIMIT = 512;

export function createTimekeeperPanelMenuHandler(deps: TimekeeperPanelMenuDependencies = {}) {
  const seenInteractionIds = new Set<string>();
  const lastSkipAtBySession = new Map<string, number>();
  const now = deps.now ?? (() => new Date());

  function markSeen(interactionId: string): boolean {
    if (seenInteractionIds.has(interactionId)) return false;
    seenInteractionIds.add(interactionId);
    if (seenInteractionIds.size > SEEN_INTERACTION_LIMIT) {
      const oldest = seenInteractionIds.values().next().value;
      if (oldest !== undefined) seenInteractionIds.delete(oldest);
    }
    return true;
  }

  return async function handlePanelMenuInteraction(
    interaction: MenuActionItemInteraction,
  ): Promise<void> {
    const parsed = parsePanelMenuCustomId(interaction.customId);
    if (!parsed) return;
    // Discord delivers one interaction id once; a replayed packet must not
    // run the mutation twice.
    if (interaction.id && !markSeen(interaction.id)) return;

    const member = interaction.member;
    const hasModeratorRole = hasPanelModeratorAccess({
      memberRoles: member?.roles,
      memberPermissions: member?.permissions,
      moderatorRoleId: deps.moderatorRoleId,
    });
    const ephemeral = (content: string) =>
      interaction.reply({ content, flags: MessageFlags.Ephemeral });

    if (!hasModeratorRole) {
      await ephemeral("この操作はモデレーターのみ実行できます。");
      return;
    }

    const snapshot = (deps.getSnapshot ?? getTimekeeperSessionSnapshot)();
    // The custom_id pins the session the panel was rendered for; a stale
    // panel must never mutate whatever session is running now.
    if (snapshot.activeSessionId !== parsed.sessionId) {
      await ephemeral(
        "このパネルは古いセッションのものです。`/timekeeper next` で最新の状態を確認してください。",
      );
      return;
    }

    if (parsed.action === "skip") {
      const lastSkipAt = lastSkipAtBySession.get(parsed.sessionId);
      if (lastSkipAt !== undefined && now().getTime() - lastSkipAt < SKIP_DEDUP_WINDOW_MS) {
        await ephemeral("skip は直前に受け付け済みです。二重にフェーズを飛ばしません。");
        return;
      }
    }

    const commandDeps: TimekeeperCommandsDependencies = {
      moderatorRoleId: deps.moderatorRoleId ?? "",
      hasModeratorRole,
      getSnapshot: deps.getSnapshot,
      now: deps.now,
      computeNextStartAt: deps.computeNextStartAt,
      timekeeperConfig: deps.timekeeperConfig,
    };

    try {
      timekeeperSubcommandHandlers[parsed.action](commandDeps);
    } catch (error) {
      await ephemeral(errorToReply(error).content);
      return;
    }

    if (parsed.action === "skip") {
      lastSkipAtBySession.set(parsed.sessionId, now().getTime());
    }

    // Re-render the panel from a fresh snapshot so the displayed state
    // (paused flag, current phase, enabled/disabled items) matches reality.
    const panel = timekeeperNext(commandDeps);
    if ("components" in panel) {
      await interaction.update({ components: panel.components });
      return;
    }
    await interaction.update({ content: panel.content });
  };
}

export function registerTimekeeperCommandHandlers(client: Client): void {
  const handler = createTimekeeperCommandHandler();

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) {
      return;
    }
    await handler.handleInteraction(interaction);
  });

  menuActionItemDispatcher(client).register(
    TIMEKEEPER_PANEL_PREFIX,
    createTimekeeperPanelMenuHandler(),
  );
}

export type { TimekeeperChatInputInteraction };
