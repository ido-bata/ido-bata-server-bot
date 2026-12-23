import type { RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import { MessageFlags } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import type { TimekeeperConfig } from "../../src/features/timekeeper/config.js";
import {
  resetTimekeeperRuntimeState,
  type TimekeeperSessionSnapshot,
} from "../../src/features/timekeeper/service.js";
import {
  buildTimekeeperCommandPayload,
  deployGuildCommands,
} from "../../src/features/timekeeper-commands/deploy.js";
import { createTimekeeperCommandHandler } from "../../src/features/timekeeper-commands/handler.js";
import {
  TimekeeperCommandError,
  timekeeperNext,
  timekeeperPause,
  timekeeperResume,
  timekeeperSkip,
} from "../../src/features/timekeeper-commands/subcommands.js";
import { COMPONENTS_V2_FLAG } from "../../src/lib/components/constants.js";
import { collectComponentText } from "../lib/component-text.js";

function fixedConfig(): TimekeeperConfig {
  return {
    startHourJst: 21,
    startMinuteJst: 0,
    textChannelId: "1487974752437141585",
    voiceChannelId: "1487974752437141585",
    phases: [
      { label: "work-1", durationMinutes: 15 },
      { label: "break-1", durationMinutes: 5 },
      { label: "work-2", durationMinutes: 30 },
      { label: "break-2", durationMinutes: 5 },
      { label: "work-3", durationMinutes: 45 },
    ],
  };
}

type CommandDeps = Parameters<typeof timekeeperNext>[0];

function deps(overrides: Partial<CommandDeps> = {}): CommandDeps {
  return {
    moderatorRoleId: "moderator-role",
    hasModeratorRole: true,
    ...overrides,
  };
}

const ACTIVE_SNAPSHOT: TimekeeperSessionSnapshot = {
  activeSessionId: "session-active",
  pendingStartAt: null,
  paused: false,
  currentPhaseLabel: "work-1",
};

const PAUSED_SNAPSHOT: TimekeeperSessionSnapshot = {
  activeSessionId: "session-active",
  pendingStartAt: null,
  paused: true,
  currentPhaseLabel: "break-1",
};

const IDLE_SNAPSHOT: TimekeeperSessionSnapshot = {
  activeSessionId: null,
  pendingStartAt: null,
  paused: false,
  currentPhaseLabel: null,
};

function panelText(result: ReturnType<typeof timekeeperNext>): string {
  if (!("components" in result)) {
    throw new Error("expected a V2 panel result");
  }
  return collectComponentText(result.components).join("\n");
}

describe("timekeeper-next command", () => {
  it("reports the next daily start time and countdown in JST", () => {
    resetTimekeeperRuntimeState();
    const now = new Date("2026-09-13T11:00:00Z"); // 20:00 JST, one hour before 21:00.
    const result = timekeeperNext(
      deps({
        now: () => now,
        timekeeperConfig: fixedConfig(),
        getSnapshot: () => IDLE_SNAPSHOT,
      }),
    );
    expect("components" in result).toBe(true);
    if (!("components" in result)) return;
    expect(result.flags).toBe(COMPONENTS_V2_FLAG | MessageFlags.Ephemeral);
    const text = panelText(result);
    expect(text).toContain("21:00");
    expect(text).toContain("あと 1時間0分");
    expect(text).toContain("work-1");
    expect(text).toContain("45分");
  });

  it("reports 'まもなく開始' when the next start is within the same minute", () => {
    const now = new Date("2026-09-14T20:59:30Z"); // 21:00 JST in 30 seconds.
    const nextStart = new Date(now.getTime() + 30_000);
    const result = timekeeperNext(
      deps({
        now: () => now,
        computeNextStartAt: () => nextStart,
        timekeeperConfig: fixedConfig(),
        getSnapshot: () => IDLE_SNAPSHOT,
      }),
    );
    expect(panelText(result)).toContain("まもなく開始");
  });

  it("uses the injected computeNextStartAt when supplied", () => {
    const fakeStart = new Date("2026-10-01T12:00:00Z");
    const result = timekeeperNext(
      deps({
        now: () => new Date("2026-09-30T00:00:00Z"),
        computeNextStartAt: () => fakeStart,
        getSnapshot: () => IDLE_SNAPSHOT,
      }),
    );
    const text = panelText(result);
    expect(text).toContain("21:00");
    expect(text).toContain("10/01");
  });

  it("prefers the scheduler-published pendingStartAt over the computed start", () => {
    const scheduled = new Date("2026-09-13T12:30:00Z"); // 21:30 JST
    const result = timekeeperNext(
      deps({
        now: () => new Date("2026-09-13T11:00:00Z"),
        getSnapshot: () => ({ ...IDLE_SNAPSHOT, pendingStartAt: scheduled }),
      }),
    );
    expect(panelText(result)).toContain("21:30");
  });

  it("falls back to the imported timekeeperConfig when none is supplied", () => {
    const result = timekeeperNext(
      deps({
        now: () => new Date("2026-09-13T11:00:00Z"),
        getSnapshot: () => IDLE_SNAPSHOT,
      }),
    );
    expect(panelText(result)).toContain("作業フェーズ");
  });

  it("renders the in-flight session state and phase from the snapshot", () => {
    resetTimekeeperRuntimeState();
    const result = timekeeperNext(
      deps({
        now: () => new Date(),
        getSnapshot: () => ACTIVE_SNAPSHOT,
      }),
    );
    const text = panelText(result);
    expect(text).toContain("セッション進行中");
    expect(text).toContain("session-active");
    expect(text).toContain("work-1");
  });

  it("marks the paused state on the panel", () => {
    const result = timekeeperNext(
      deps({
        now: () => new Date(),
        getSnapshot: () => PAUSED_SNAPSHOT,
      }),
    );
    expect(panelText(result)).toContain("一時停止中");
  });

  it("omits the moderator overflow menu for non-moderators", () => {
    const result = timekeeperNext(
      deps({
        now: () => new Date(),
        getSnapshot: () => ACTIVE_SNAPSHOT,
        hasModeratorRole: false,
      }),
    );
    if (!("components" in result)) throw new Error("expected a V2 panel result");
    const types = JSON.stringify(result.components);
    expect(types).not.toContain('"type":25');
  });

  it("includes state-aware moderator menu items for moderators", () => {
    const result = timekeeperNext(
      deps({
        now: () => new Date(),
        getSnapshot: () => PAUSED_SNAPSHOT,
      }),
    );
    if (!("components" in result)) throw new Error("expected a V2 panel result");
    const serialized = JSON.stringify(result.components);
    expect(serialized).toContain('"type":25');
    expect(serialized).toContain("tkpanel:pause:session-active");
    expect(serialized).toContain("tkpanel:resume:session-active");
    expect(serialized).toContain("tkpanel:skip:session-active");
    // Paused session: pause disabled, resume enabled. `disabled` serializes
    // before `custom_id` inside each menu action item object.
    const pauseItem = serialized.match(
      /"disabled":(true|false)[^}]*"custom_id":"tkpanel:pause:session-active"/,
    );
    expect(pauseItem?.[1]).toBe("true");
    const resumeItem = serialized.match(
      /"disabled":(true|false)[^}]*"custom_id":"tkpanel:resume:session-active"/,
    );
    expect(resumeItem?.[1]).toBe("false");
  });
});

describe("timekeeper-pause command", () => {
  it("throws a permission error when the moderator role is not held", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperPause(deps({ hasModeratorRole: false }))).toThrowError(
      TimekeeperCommandError,
    );
    expect(() => timekeeperPause(deps({ hasModeratorRole: false }))).toThrow(/モデレーター/);
  });

  it("throws no-active-session when called without an active session", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperPause(deps())).toThrowError(TimekeeperCommandError);
    expect(() => timekeeperPause(deps())).toThrow(/進行中/);
  });

  it("throws already-paused when the snapshot reports paused", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperPause(deps({ getSnapshot: () => PAUSED_SNAPSHOT }))).toThrowError(
      TimekeeperCommandError,
    );
    expect(() => timekeeperPause(deps({ getSnapshot: () => PAUSED_SNAPSHOT }))).toThrow(
      /すでに pause/,
    );
  });
});

describe("timekeeper-resume command", () => {
  it("throws permission error for non-moderators", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperResume(deps({ hasModeratorRole: false }))).toThrowError(
      TimekeeperCommandError,
    );
  });

  it("throws no-active-session when no session is active", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperResume(deps())).toThrowError(/進行中/);
  });

  it("throws not-paused when the session is not paused", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperResume(deps({ getSnapshot: () => ACTIVE_SNAPSHOT }))).toThrow(
      /pause されていません/,
    );
  });
});

describe("timekeeper-skip command", () => {
  it("throws permission error for non-moderators", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperSkip(deps({ hasModeratorRole: false }))).toThrowError(
      TimekeeperCommandError,
    );
  });

  it("throws no-active-session when no session is active", () => {
    resetTimekeeperRuntimeState();
    expect(() => timekeeperSkip(deps())).toThrowError(/進行中/);
  });
});

describe("handler dispatch", () => {
  function createInteractionHarness(subcommand: string) {
    const reply = vi.fn(async (options: { content: string; ephemeral?: boolean }) => options);
    const interaction = {
      isChatInputCommand: () => true,
      isRepliable: () => true,
      commandName: "timekeeper",
      options: { getSubcommand: () => subcommand },
      memberPermissions: { has: () => true },
      user: { id: "user-1" },
      reply,
    };
    return { interaction, reply };
  }

  it("replies to /timekeeper next with an ephemeral V2 panel", async () => {
    resetTimekeeperRuntimeState();
    const { interaction, reply } = createInteractionHarness("next");
    const handler = createTimekeeperCommandHandler();
    await handler.handleInteraction(interaction);
    expect(reply).toHaveBeenCalledTimes(1);
    const sent = reply.mock.calls[0]?.[0] as {
      components?: unknown[];
      flags?: number;
      content?: string;
    };
    expect(sent.flags).toBe(COMPONENTS_V2_FLAG | MessageFlags.Ephemeral);
    expect(sent.content).toBeUndefined();
    expect(collectComponentText(sent.components).join("\n")).toContain("次回セッション開始");
  });

  it("replies with an ephemeral error when no session is active", async () => {
    resetTimekeeperRuntimeState();
    const { interaction, reply } = createInteractionHarness("pause");
    const handler = createTimekeeperCommandHandler();
    await handler.handleInteraction(interaction);
    expect(reply.mock.calls[0]?.[0]?.content).toContain("進行中");
    expect(reply.mock.calls[0]?.[0]).toMatchObject({ ephemeral: true });
  });

  it("ignores interactions from other commands", async () => {
    resetTimekeeperRuntimeState();
    const reply = vi.fn(async () => undefined);
    const interaction = {
      isChatInputCommand: () => true,
      isRepliable: () => true,
      commandName: "ping",
      options: { getSubcommand: () => "next" },
      memberPermissions: { has: () => true },
      user: { id: "user-1" },
      reply,
    };
    const handler = createTimekeeperCommandHandler();
    await handler.handleInteraction(interaction);
    expect(reply).not.toHaveBeenCalled();
  });

  it("calls buildDependencies when supplied and lets it gate the call", async () => {
    resetTimekeeperRuntimeState();
    const reply = vi.fn(async (options: { content: string; ephemeral?: boolean }) => options);
    const buildDependencies = vi.fn(() => ({
      moderatorRoleId: "moderator-role",
      hasModeratorRole: false,
    }));
    const interaction = {
      isChatInputCommand: () => true,
      isRepliable: () => true,
      commandName: "timekeeper",
      options: { getSubcommand: () => "pause" },
      memberPermissions: { has: () => true },
      user: { id: "user-1" },
      reply,
    };
    const handler = createTimekeeperCommandHandler({ buildDependencies });
    await handler.handleInteraction(interaction);
    expect(buildDependencies).toHaveBeenCalled();
    const firstCall = reply.mock.calls[0] as [{ content: string; ephemeral?: boolean }] | undefined;
    expect(firstCall?.[0]?.content).toMatch(/モデレーター/);
  });

  it("ignores non-chat-input commands", async () => {
    resetTimekeeperRuntimeState();
    const reply = vi.fn(async () => undefined);
    const interaction = {
      isChatInputCommand: () => false,
      isRepliable: () => true,
      commandName: "timekeeper",
      options: { getSubcommand: () => "next" },
      memberPermissions: { has: () => true },
      user: { id: "user-1" },
      reply,
    };
    const handler = createTimekeeperCommandHandler();
    await handler.handleInteraction(interaction);
    expect(reply).not.toHaveBeenCalled();
  });
});

describe("deployGuildCommands", () => {
  it("PUTs every aggregated payload in a single bulk request", async () => {
    const put = vi.fn(async () => undefined);
    const payloads = [buildTimekeeperCommandPayload()];
    const result = await deployGuildCommands({
      token: "token",
      clientId: "client-1",
      guildId: "guild-1",
      payloads,
      rest: { put },
    });
    expect(put).toHaveBeenCalledTimes(1);
    const [route, options] = put.mock.calls[0] as unknown as [string, { body: unknown[] }];
    expect(route).toBe("/applications/client-1/guilds/guild-1/commands");
    expect(options.body).toBe(payloads);
    expect(options.body).toHaveLength(1);
    expect(result).toEqual({ registered: 1 });
  });

  it("accepts payloads from multiple features without making extra PUTs", async () => {
    const put = vi.fn(async () => undefined);
    const timekeeperPayload = buildTimekeeperCommandPayload();
    const pingPayload = {
      name: "ping",
      description: "pong",
    } as unknown as RESTPostAPIChatInputApplicationCommandsJSONBody;
    const result = await deployGuildCommands({
      token: "token",
      clientId: "client-1",
      guildId: "guild-1",
      payloads: [timekeeperPayload, pingPayload],
      rest: { put },
    });
    expect(put).toHaveBeenCalledTimes(1);
    const [, options] = put.mock.calls[0] as unknown as [string, { body: unknown[] }];
    expect(options.body).toHaveLength(2);
    expect(result).toEqual({ registered: 2 });
  });

  it("rejects missing credentials before calling REST", async () => {
    const put = vi.fn(async () => undefined);
    const payloads = [buildTimekeeperCommandPayload()];
    await expect(
      deployGuildCommands({ token: "", clientId: "c", guildId: "g", payloads, rest: { put } }),
    ).rejects.toThrow(/token/);
    await expect(
      deployGuildCommands({ token: "t", clientId: "", guildId: "g", payloads, rest: { put } }),
    ).rejects.toThrow(/clientId/);
    await expect(
      deployGuildCommands({ token: "t", clientId: "c", guildId: "", payloads, rest: { put } }),
    ).rejects.toThrow(/guildId/);
  });
});

describe("buildTimekeeperCommandPayload", () => {
  it("exposes 4 subcommands named next, pause, resume, skip", () => {
    const payload = buildTimekeeperCommandPayload();
    expect(payload.name).toBe("timekeeper");
    const subcommands = (payload as unknown as { options: { name: string }[] }).options;
    expect(subcommands.map((s) => s.name).sort()).toEqual(["next", "pause", "resume", "skip"]);
  });

  it("keeps every subcommand description under Discord's 100-char limit", () => {
    const payload = buildTimekeeperCommandPayload();
    const subcommands = (payload as unknown as { options: { description: string }[] }).options;
    for (const sub of subcommands) {
      expect(sub.description.length).toBeGreaterThan(0);
      expect(sub.description.length).toBeLessThanOrEqual(100);
    }
  });
});
