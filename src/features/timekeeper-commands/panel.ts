import { PermissionsBitField } from "discord.js";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";

import {
  actionRowComponent,
  collapsibleComponent,
  collapsibleItem,
  menuActionItem,
  overflowMenuComponent,
  overflowMenuGroup,
  textDisplayComponent,
} from "../../lib/components/builders.js";
import type { TimekeeperConfig } from "../timekeeper/config.js";
import type { TimekeeperSessionSnapshot } from "../timekeeper/service.js";
import { timekeeperCommandsConfig } from "./config.js";

/**
 * `/timekeeper next` ephemeral session panel (Components V2).
 *
 * The panel is read-only for regular members; moderators additionally get
 * an Overflow Menu whose Menu Action Items route through the
 * `component_type: 26` boundary in `lib/components/menu-action.ts`.
 * Every menu `custom_id` embeds the session id it was rendered for so a
 * stale panel cannot mutate a newer session.
 */

export const TIMEKEEPER_PANEL_PREFIX = "tkpanel:";

export type TimekeeperPanelAction = "pause" | "resume" | "skip";

const PANEL_ACTIONS: readonly TimekeeperPanelAction[] = ["pause", "resume", "skip"];

export function panelMenuCustomId(action: TimekeeperPanelAction, sessionId: string): string {
  return `${TIMEKEEPER_PANEL_PREFIX}${action}:${sessionId}`;
}

export function parsePanelMenuCustomId(
  customId: string,
): { action: TimekeeperPanelAction; sessionId: string } | null {
  if (!customId.startsWith(TIMEKEEPER_PANEL_PREFIX)) return null;
  const rest = customId.slice(TIMEKEEPER_PANEL_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const action = rest.slice(0, separator);
  const sessionId = rest.slice(separator + 1);
  if (sessionId.length === 0) return null;
  if (!PANEL_ACTIONS.includes(action as TimekeeperPanelAction)) return null;
  return { action: action as TimekeeperPanelAction, sessionId };
}

export type SessionPanelInput = {
  snapshot: TimekeeperSessionSnapshot;
  /** Resolved next daily start; `null` when the scheduler is disabled. */
  nextStartAt: Date | null;
  /** Reference time for the countdown label. */
  now: Date;
  config: TimekeeperConfig;
  /** Whether the viewer may see (and use) the moderator overflow menu. */
  canModerate: boolean;
};

function formatJst(date: Date): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function formatCountdown(diffMs: number): string {
  if (diffMs <= 60_000) {
    return "まもなく開始";
  }
  const totalMinutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return `${hours}時間${minutes}分`;
  }
  return `${minutes}分`;
}

function statusHeader(input: SessionPanelInput): string {
  const { snapshot, nextStartAt, now } = input;
  if (snapshot.activeSessionId) {
    const lines = [
      `**セッション進行中**${snapshot.paused ? "（一時停止中）" : ""}`,
      `現在のフェーズ: ${snapshot.currentPhaseLabel ?? "不明"}`,
      `session id: ${snapshot.activeSessionId}`,
    ];
    return lines.join("\n");
  }
  if (nextStartAt) {
    const diffMs = nextStartAt.getTime() - now.getTime();
    return `次回セッション開始: ${formatJst(nextStartAt)}（あと ${formatCountdown(diffMs)}）`;
  }
  return "次回セッションはスケジュールされていません。";
}

function phaseItems(input: SessionPanelInput) {
  const { config, snapshot } = input;
  const total = config.phases.length;
  return config.phases.map((phase, index) => {
    const isCurrent =
      snapshot.currentPhaseLabel !== null && phase.label === snapshot.currentPhaseLabel;
    const description = `${index + 1}/${total} ・ ${phase.durationMinutes}分${isCurrent ? " ・ 進行中" : ""}`;
    return collapsibleItem({
      label: phase.label,
      description,
      components: [
        textDisplayComponent(
          `所要時間: ${phase.durationMinutes}分${isCurrent ? "（現在進行中）" : ""}`,
        ),
      ],
    });
  });
}

function moderatorMenu(snapshot: TimekeeperSessionSnapshot): APIMessageTopLevelComponent {
  const sessionId = snapshot.activeSessionId ?? "idle";
  const active = snapshot.activeSessionId !== null;
  const group = overflowMenuGroup({
    label: "セッション操作",
    items: [
      menuActionItem({
        label: "一時停止",
        description: "phase-ending-soon の通知を抑止します",
        customId: panelMenuCustomId("pause", sessionId),
        disabled: !active || snapshot.paused,
      }),
      menuActionItem({
        label: "再開",
        description: "一時停止を解除します",
        customId: panelMenuCustomId("resume", sessionId),
        disabled: !active || !snapshot.paused,
      }),
      menuActionItem({
        label: "次のフェーズへ",
        description: "現在の待機を中断して次へ進みます",
        customId: panelMenuCustomId("skip", sessionId),
        disabled: !active,
      }),
    ],
  });
  return actionRowComponent([overflowMenuComponent([group])]);
}

/**
 * Build the ephemeral `/timekeeper next` panel. Always stays inside the
 * 40-component / 4000-character V2 budgets: one header, one collapsible
 * (max 10 items — the config enforces exactly 5 phases), and at most one
 * action row.
 */
export function buildSessionPanel(input: SessionPanelInput): APIMessageTopLevelComponent[] {
  const components: APIMessageTopLevelComponent[] = [
    textDisplayComponent(statusHeader(input)),
    collapsibleComponent(phaseItems(input)),
  ];
  if (input.canModerate) {
    components.push(moderatorMenu(input.snapshot));
  }
  return components;
}

/**
 * Re-evaluate the moderator gate for a raw Menu Action Item packet. Mirrors
 * the slash-command default: configured moderator role wins, otherwise the
 * Administrator permission bit on the interaction member.
 */
export function hasPanelModeratorAccess(input: {
  memberRoles?: readonly string[];
  memberPermissions?: string;
  moderatorRoleId?: string;
}): boolean {
  const roleId = input.moderatorRoleId ?? timekeeperCommandsConfig.moderatorRoleId;
  if (roleId.length > 0) {
    return input.memberRoles?.includes(roleId) === true;
  }
  if (!input.memberPermissions) return false;
  try {
    return (BigInt(input.memberPermissions) & PermissionsBitField.Flags.Administrator) !== 0n;
  } catch {
    return false;
  }
}
