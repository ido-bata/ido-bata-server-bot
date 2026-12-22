import { MessageFlags } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import {
  bindDiscordCalendarCommands,
  createCalendarSlashCommand,
} from "../../src/features/ical-calendar/discord.js";
import {
  buildEventListComponents,
  CALENDAR_LIST_PAGE_SIZE,
  calendarListButtonId,
  parseCalendarListButtonId,
} from "../../src/features/ical-calendar/format.js";
import type { CalendarService } from "../../src/features/ical-calendar/service.js";
import type { CalendarEvent } from "../../src/features/ical-calendar/types.js";
import { COMPONENTS_V2_FLAG } from "../../src/lib/components/constants.js";
import { collectComponentText } from "../lib/component-text.js";

const NOW = new Date("2026-09-13T00:00:00Z"); // 09:00 JST

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    uid: "team:evt",
    sourceId: "team",
    summary: "Sample",
    description: "",
    location: "",
    startAt: new Date("2026-09-20T22:00:00Z"), // 2026-09-21 07:00 JST
    endAt: new Date("2026-09-20T23:00:00Z"),
    isAllDay: false,
    ...overrides,
  };
}

const SOURCE_NAMES = new Map([
  ["team", "チームカレンダー"],
  ["public", "公開カレンダー"],
]);

function componentTypes(components: unknown[]): number[] {
  return components.map((c) => (c as { type: number }).type);
}

describe("buildEventListComponents", () => {
  it("renders a dedicated message when there are no events", () => {
    const components = buildEventListComponents([], SOURCE_NAMES, 0, NOW);
    const text = collectComponentText(components).join("\n");
    expect(text).toContain("予定されているイベントはありません");
    expect(componentTypes(components)).not.toContain(24);
  });

  it("keeps the service-provided start-time order", () => {
    const events = [
      makeEvent({ uid: "b", summary: "Later", startAt: new Date("2026-09-22T00:00:00Z") }),
      makeEvent({ uid: "a", summary: "Earlier", startAt: new Date("2026-09-21T00:00:00Z") }),
    ];
    const components = buildEventListComponents(events, SOURCE_NAMES, 0, NOW);
    const labels = collectComponentText(components).filter(
      (t) => t.includes("Earlier") || t.includes("Later"),
    );
    expect(labels[0]).toContain("Earlier");
    expect(labels[1]).toContain("Later");
  });

  it("distinguishes all-day, ongoing, and missing end-time events", () => {
    const events = [
      makeEvent({
        uid: "all-day",
        summary: "AllDay",
        isAllDay: true,
        startAt: new Date("2026-09-14T00:00:00+09:00"),
        endAt: null,
      }),
      makeEvent({
        uid: "ongoing",
        summary: "Ongoing",
        startAt: new Date("2026-09-12T20:00:00Z"), // 05:00 JST, before NOW
        endAt: new Date("2026-09-13T05:00:00Z"), // 14:00 JST, after NOW
      }),
      makeEvent({
        uid: "no-end",
        summary: "NoEnd",
        endAt: null,
      }),
    ];
    const text = collectComponentText(buildEventListComponents(events, SOURCE_NAMES, 0, NOW)).join(
      "\n",
    );
    expect(text).toContain("終日");
    expect(text).toContain("開催中");
    expect(text).toContain("終了時刻なし");
    expect(text).toContain("終了: 2026-09-13 14:00");
  });

  it("omits absent detail fields and shows calendar name, times, and event id", () => {
    const events = [
      makeEvent({
        uid: "team:detail-1",
        summary: "Detail",
        location: "会議室A",
        description: "持ち物あり",
      }),
    ];
    const text = collectComponentText(buildEventListComponents(events, SOURCE_NAMES, 0, NOW)).join(
      "\n",
    );
    expect(text).toContain("カレンダー: チームカレンダー");
    expect(text).toContain("場所: 会議室A");
    expect(text).toContain("説明: 持ち物あり");
    expect(text).toContain("イベントID: team:detail-1");
  });

  it("omits location/description/end lines when the event lacks them", () => {
    const events = [
      makeEvent({ uid: "bare", summary: "Bare", location: "", description: "", endAt: null }),
    ];
    const text = collectComponentText(buildEventListComponents(events, SOURCE_NAMES, 0, NOW)).join(
      "\n",
    );
    expect(text).not.toContain("場所:");
    expect(text).not.toContain("説明:");
    expect(text).not.toContain("終了:");
    expect(text).toContain("イベントID: bare");
  });

  it("truncates over-long summaries and descriptions safely", () => {
    const longSummary = "とても長いイベント名".repeat(20);
    const longDescription = "詳細説明".repeat(600);
    const events = [makeEvent({ uid: "long", summary: longSummary, description: longDescription })];
    const components = buildEventListComponents(events, SOURCE_NAMES, 0, NOW);
    const text = collectComponentText(components).join("\n");
    for (const node of JSON.stringify(components).matchAll(/"label":"([^"]*)"/g)) {
      expect(node[1]?.length).toBeLessThanOrEqual(100);
    }
    expect(text).toContain("イベントID: long");
    expect(text.length).toBeLessThan(4000);
  });

  it("renders duplicate uids as separate collapsible items", () => {
    const events = [
      makeEvent({ uid: "dup", summary: "First" }),
      makeEvent({ uid: "dup", summary: "Second" }),
    ];
    const text = collectComponentText(buildEventListComponents(events, SOURCE_NAMES, 0, NOW)).join(
      "\n",
    );
    expect(text).toContain("First");
    expect(text).toContain("Second");
    expect(text.match(/イベントID: dup/g)).toHaveLength(2);
  });

  it("paginates at 10 events per page with nav buttons", () => {
    const events = Array.from({ length: CALENDAR_LIST_PAGE_SIZE + 1 }, (_, i) =>
      makeEvent({ uid: `evt-${i}`, summary: `Event ${i}` }),
    );
    const page0 = buildEventListComponents(events, SOURCE_NAMES, 0, NOW);
    const page1 = buildEventListComponents(events, SOURCE_NAMES, 1, NOW);

    const text0 = collectComponentText(page0).join("\n");
    const text1 = collectComponentText(page1).join("\n");
    expect(text0).toContain("Event 0");
    expect(text0).toContain("Event 9");
    expect(text0).not.toContain("Event 10");
    expect(text1).toContain("Event 10");
    expect(text1).not.toContain("Event 9 ");

    // Nav row present on both pages; prev disabled on page 0, next disabled on last.
    expect(componentTypes(page0)).toContain(1);
    expect(componentTypes(page1)).toContain(1);
    const serialized0 = JSON.stringify(page0);
    expect(serialized0).toContain(calendarListButtonId("next", 1));
    expect(serialized0).toContain('"disabled":true'); // prev button
  });

  it("clamps out-of-range pages instead of rendering empty content", () => {
    const events = Array.from({ length: 3 }, (_, i) =>
      makeEvent({ uid: `evt-${i}`, summary: `Event ${i}` }),
    );
    const components = buildEventListComponents(events, SOURCE_NAMES, 99, NOW);
    const text = collectComponentText(components).join("\n");
    expect(text).toContain("Event 0");
    expect(text).toContain("1/1 ページ");
  });
});

describe("calendar list button ids", () => {
  it("round-trips direction and target page", () => {
    expect(parseCalendarListButtonId(calendarListButtonId("next", 2))).toEqual({
      direction: "next",
      page: 2,
    });
    expect(parseCalendarListButtonId(calendarListButtonId("prev", 0))).toEqual({
      direction: "prev",
      page: 0,
    });
  });

  it("rejects foreign custom ids and negative pages", () => {
    expect(parseCalendarListButtonId("announce:confirm:d1")).toBeNull();
    expect(parseCalendarListButtonId("calendar:list:prev:-1")).toBeNull();
    expect(parseCalendarListButtonId("calendar:list:sideways:1")).toBeNull();
  });
});

describe("bindDiscordCalendarCommands list reply", () => {
  function fakeService(events: CalendarEvent[]): CalendarService {
    return {
      buildSourceNameMap: () => SOURCE_NAMES,
      listUpcomingEvents: () => events,
      resolveEvent: (id: string) => events.find((e) => e.uid === id) ?? null,
      formatShow: (event: CalendarEvent) => `show:${event.uid}`,
      formatList: () => "legacy",
      fetchAndCacheAll: async () => ({ cache: { sources: [] }, failedSources: [] }),
      refreshIfStale: async () => undefined,
      startScheduler: () => undefined,
      stopScheduler: () => undefined,
    };
  }

  function captureBinder(service: CalendarService) {
    const listeners: ((interaction: unknown) => Promise<void>)[] = [];
    const client = {
      on: (_event: string, listener: (interaction: unknown) => Promise<void>) => {
        listeners.push(listener);
      },
    };
    bindDiscordCalendarCommands(client as never, service, createCalendarSlashCommand()).bind();
    return listeners;
  }

  it("replies to /calendar list with an ephemeral V2 payload and no mention parsing", async () => {
    const events = [makeEvent({ uid: "e1", summary: "One" })];
    const [listener] = captureBinder(fakeService(events));
    const reply = vi.fn(async (options?: Record<string, unknown>) => options);
    await listener?.({
      isChatInputCommand: () => true,
      isButton: () => false,
      commandName: "calendar",
      options: { getSubcommand: () => "list", getString: () => null },
      reply,
    });
    expect(reply).toHaveBeenCalledTimes(1);
    const sent = reply.mock.calls[0]?.[0] as {
      components?: unknown[];
      flags?: number;
      allowedMentions?: { parse: string[] };
      content?: string;
    };
    expect(sent.content).toBeUndefined();
    expect(sent.flags).toBe(COMPONENTS_V2_FLAG | MessageFlags.Ephemeral);
    expect(sent.allowedMentions?.parse).toEqual([]);
    expect(collectComponentText(sent.components).join("\n")).toContain("One");
  });

  it("updates the message in place when the next-page button is clicked", async () => {
    const events = Array.from({ length: CALENDAR_LIST_PAGE_SIZE + 1 }, (_, i) =>
      makeEvent({ uid: `evt-${i}`, summary: `Event ${i}` }),
    );
    const [listener] = captureBinder(fakeService(events));
    const update = vi.fn(async (options?: Record<string, unknown>) => options);
    const reply = vi.fn(async (options?: Record<string, unknown>) => options);
    await listener?.({
      isChatInputCommand: () => false,
      isButton: () => true,
      customId: calendarListButtonId("next", 1),
      update,
      reply,
    });
    expect(reply).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    const sent = update.mock.calls[0]?.[0] as { components?: unknown[] };
    expect(collectComponentText(sent.components).join("\n")).toContain("Event 10");
  });

  it("clamps a stale next-page button to the last page", async () => {
    const events = Array.from({ length: CALENDAR_LIST_PAGE_SIZE + 1 }, (_, i) =>
      makeEvent({ uid: `evt-${i}`, summary: `Event ${i}` }),
    );
    const [listener] = captureBinder(fakeService(events));
    const update = vi.fn(async (options?: Record<string, unknown>) => options);
    await listener?.({
      isChatInputCommand: () => false,
      isButton: () => true,
      customId: calendarListButtonId("next", 42),
      update,
      reply: vi.fn(async (options?: Record<string, unknown>) => options),
    });
    const sent = update.mock.calls[0]?.[0] as { components?: unknown[] };
    const text = collectComponentText(sent.components).join("\n");
    expect(text).toContain("2/2 ページ");
    expect(text).toContain("Event 10");
  });

  it("keeps /calendar show returning plain content", async () => {
    const events = [makeEvent({ uid: "show-me" })];
    const [listener] = captureBinder(fakeService(events));
    const reply = vi.fn(async (options?: Record<string, unknown>) => options);
    await listener?.({
      isChatInputCommand: () => true,
      isButton: () => false,
      commandName: "calendar",
      options: { getSubcommand: () => "show", getString: () => "show-me" },
      reply,
    });
    expect(reply).toHaveBeenCalledWith({ content: "show:show-me", ephemeral: true });
  });
});
