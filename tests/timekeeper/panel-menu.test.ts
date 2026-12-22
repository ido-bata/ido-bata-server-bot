import { PermissionsBitField } from "discord.js";
import { MessageFlags } from "discord-api-types/v10";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  pauseTimekeeperSession,
  requestTimekeeperSkip,
  resetTimekeeperRuntimeState,
  type TimekeeperSessionSnapshot,
} from "../../src/features/timekeeper/service.js";
import { createTimekeeperPanelMenuHandler } from "../../src/features/timekeeper-commands/handler.js";
import {
  panelMenuCustomId,
  parsePanelMenuCustomId,
} from "../../src/features/timekeeper-commands/panel.js";
import type { MenuActionItemInteraction } from "../../src/lib/components/menu-action.js";

vi.mock("../../src/features/timekeeper/service.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    pauseTimekeeperSession: vi.fn(() => true),
    resumeTimekeeperSession: vi.fn(() => true),
    requestTimekeeperSkip: vi.fn(() => true),
  };
});

const ADMIN_PERMISSIONS = PermissionsBitField.Flags.Administrator.toString();

const ACTIVE_SNAPSHOT: TimekeeperSessionSnapshot = {
  activeSessionId: "session-active",
  pendingStartAt: null,
  paused: false,
  currentPhaseLabel: "work-1",
};

const PAUSED_SNAPSHOT: TimekeeperSessionSnapshot = {
  ...ACTIVE_SNAPSHOT,
  paused: true,
};

const IDLE_SNAPSHOT: TimekeeperSessionSnapshot = {
  activeSessionId: null,
  pendingStartAt: null,
  paused: false,
  currentPhaseLabel: null,
};

type FakeMenuInteraction = {
  id: string;
  customId: string;
  member?: { roles: string[]; permissions?: string };
  reply: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

function createInteraction(
  customId: string,
  options: { id?: string; admin?: boolean; roles?: string[] } = {},
): FakeMenuInteraction {
  const admin = options.admin ?? true;
  return {
    id: options.id ?? `interaction-${Math.random().toString(36).slice(2)}`,
    customId,
    member: {
      roles: options.roles ?? [],
      permissions: admin ? ADMIN_PERMISSIONS : "0",
    },
    reply: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
  };
}

function asMenuInteraction(fake: FakeMenuInteraction): MenuActionItemInteraction {
  return fake as unknown as MenuActionItemInteraction;
}

function depsWith(snapshot: TimekeeperSessionSnapshot) {
  return { getSnapshot: () => snapshot, moderatorRoleId: "" };
}

describe("parsePanelMenuCustomId", () => {
  it("parses action and session id, including colons inside the session id", () => {
    const parsed = parsePanelMenuCustomId(panelMenuCustomId("pause", "2026-01-01T00:00:00.000Z"));
    expect(parsed).toEqual({ action: "pause", sessionId: "2026-01-01T00:00:00.000Z" });
  });

  it("rejects foreign prefixes and unknown actions", () => {
    expect(parsePanelMenuCustomId("other:pause:x")).toBeNull();
    expect(parsePanelMenuCustomId("tkpanel:explode:x")).toBeNull();
    expect(parsePanelMenuCustomId("tkpanel:pause:")).toBeNull();
  });
});

describe("timekeeper panel menu handler", () => {
  beforeEach(() => {
    resetTimekeeperRuntimeState();
    vi.clearAllMocks();
  });

  it("runs pause for a moderator and updates the panel", async () => {
    const handler = createTimekeeperPanelMenuHandler(depsWith(ACTIVE_SNAPSHOT));
    const interaction = createInteraction(panelMenuCustomId("pause", "session-active"));
    await handler(asMenuInteraction(interaction));
    expect(pauseTimekeeperSession).toHaveBeenCalledTimes(1);
    expect(interaction.update).toHaveBeenCalledTimes(1);
    const sent = interaction.update.mock.calls[0]?.[0] as { components?: unknown[] };
    expect(Array.isArray(sent.components)).toBe(true);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("rejects non-moderators before touching session state", async () => {
    const handler = createTimekeeperPanelMenuHandler(depsWith(ACTIVE_SNAPSHOT));
    const interaction = createInteraction(panelMenuCustomId("pause", "session-active"), {
      admin: false,
    });
    await handler(asMenuInteraction(interaction));
    expect(pauseTimekeeperSession).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    const sent = interaction.reply.mock.calls[0]?.[0] as { flags?: number };
    expect(sent.flags).toBe(MessageFlags.Ephemeral);
  });

  it("rejects a stale panel whose session id no longer matches", async () => {
    const handler = createTimekeeperPanelMenuHandler(depsWith(ACTIVE_SNAPSHOT));
    const interaction = createInteraction(panelMenuCustomId("skip", "session-old"));
    await handler(asMenuInteraction(interaction));
    expect(requestTimekeeperSkip).not.toHaveBeenCalled();
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
  });

  it("rejects panel actions when no session is active", async () => {
    const handler = createTimekeeperPanelMenuHandler(depsWith(IDLE_SNAPSHOT));
    const interaction = createInteraction(panelMenuCustomId("pause", "idle"));
    await handler(asMenuInteraction(interaction));
    expect(pauseTimekeeperSession).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
  });

  it("surfaces command errors as ephemeral replies without updating the panel", async () => {
    const handler = createTimekeeperPanelMenuHandler(depsWith(PAUSED_SNAPSHOT));
    const interaction = createInteraction(panelMenuCustomId("pause", "session-active"));
    await handler(asMenuInteraction(interaction));
    // PAUSED_SNAPSHOT makes timekeeperPause throw already-paused.
    expect(interaction.update).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    const sent = interaction.reply.mock.calls[0]?.[0] as { content?: string };
    expect(sent.content).toContain("すでに pause");
  });

  it("ignores replayed interaction ids", async () => {
    const handler = createTimekeeperPanelMenuHandler(depsWith(ACTIVE_SNAPSHOT));
    const interaction = createInteraction(panelMenuCustomId("resume", "session-active"), {
      id: "dup-1",
    });
    // ACTIVE_SNAPSHOT is not paused, so resume throws not-paused — but the
    // point is the second delivery must not even reach the command layer.
    await handler(asMenuInteraction(interaction));
    await handler(asMenuInteraction(interaction));
    expect(interaction.reply).toHaveBeenCalledTimes(1);
  });

  it("deduplicates rapid skip clicks within the window", async () => {
    let tick = 1_000;
    const handler = createTimekeeperPanelMenuHandler({
      ...depsWith(ACTIVE_SNAPSHOT),
      now: () => new Date(tick),
    });
    const first = createInteraction(panelMenuCustomId("skip", "session-active"), { id: "s1" });
    const second = createInteraction(panelMenuCustomId("skip", "session-active"), { id: "s2" });
    await handler(asMenuInteraction(first));
    tick += 500;
    await handler(asMenuInteraction(second));
    expect(requestTimekeeperSkip).toHaveBeenCalledTimes(1);
    expect(second.reply).toHaveBeenCalledTimes(1);

    tick += 4_000;
    const third = createInteraction(panelMenuCustomId("skip", "session-active"), { id: "s3" });
    await handler(asMenuInteraction(third));
    expect(requestTimekeeperSkip).toHaveBeenCalledTimes(2);
  });

  it("honours the configured moderator role over the permission bit", async () => {
    const handler = createTimekeeperPanelMenuHandler({
      getSnapshot: () => ACTIVE_SNAPSHOT,
      moderatorRoleId: "role-mod",
    });
    const withRole = createInteraction(panelMenuCustomId("resume", "session-active"), {
      admin: false,
      roles: ["role-mod"],
    });
    await handler(asMenuInteraction(withRole));
    // Role match passes the gate; resume then fails on not-paused state,
    // proving the gate let the command layer run.
    expect(withRole.reply).toHaveBeenCalledTimes(1);
    const sent = withRole.reply.mock.calls[0]?.[0] as { content?: string };
    expect(sent.content).toContain("pause されていません");

    const withoutRole = createInteraction(panelMenuCustomId("resume", "session-active"), {
      id: "no-role",
      admin: true,
      roles: [],
    });
    await handler(asMenuInteraction(withoutRole));
    const denied = withoutRole.reply.mock.calls[0]?.[0] as { content?: string };
    expect(denied.content).toContain("モデレーター");
  });
});
