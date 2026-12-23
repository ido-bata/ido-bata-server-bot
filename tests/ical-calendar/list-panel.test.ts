import { MessageFlags } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import {
  bindDiscordCalendarCommands,
  createCalendarSlashCommand,
} from "../../src/features/ical-calendar/discord.js";
import {
  buildCalendarListPages,
  buildEventListComponents,
  CALENDAR_LIST_PAGE_SIZE,
  calendarListButtonId,
  parseCalendarListButtonId,
} from "../../src/features/ical-calendar/format.js";
import type { CalendarService } from "../../src/features/ical-calendar/service.js";
import type { CalendarEvent } from "../../src/features/ical-calendar/types.js";
import { COMPONENTS_V2_FLAG } from "../../src/lib/components/constants.js";
import { measureTextChars } from "../../src/lib/components/reply.js";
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
    const joined = collectComponentText(components).join("\n");
    expect(joined.indexOf("Earlier")).toBeGreaterThanOrEqual(0);
    expect(joined.indexOf("Earlier")).toBeLessThan(joined.indexOf("Later"));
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

describe("buildCalendarListPages", () => {
  function allEventTexts(pages: ReturnType<typeof buildCalendarListPages>): string[] {
    return pages.map((page) => collectComponentText(page).join("\n"));
  }

  it("splits pages by the text budget so long descriptions never lose events", () => {
    // ~1500 chars each: three of these overflow the old count-only page
    // budget even though they fit the 10-event cap.
    const longDescription = "詳細説明".repeat(375);
    const events = [0, 1, 2].map((i) =>
      makeEvent({ uid: `long-${i}`, summary: `Long ${i}`, description: longDescription }),
    );
    const pages = buildCalendarListPages(events, SOURCE_NAMES, NOW);
    expect(pages.length).toBeGreaterThan(1);
    const texts = allEventTexts(pages);
    for (const uid of ["long-0", "long-1", "long-2"]) {
      const hits = texts.filter((t) => t.includes(`イベントID: ${uid}`));
      expect(hits).toHaveLength(1);
    }
    for (const page of pages) {
      expect(measureTextChars(page)).toBeLessThanOrEqual(4000);
      expect(page.length).toBeLessThanOrEqual(40);
    }
  });

  it("keeps every event reachable exactly once across mixed-size pages", () => {
    const events = Array.from({ length: 25 }, (_, i) =>
      makeEvent({
        uid: `mix-${i}`,
        summary: `Mix ${i}`,
        description: i % 3 === 0 ? "詳細".repeat(500) : "",
      }),
    );
    const pages = buildCalendarListPages(events, SOURCE_NAMES, NOW);
    const joined = allEventTexts(pages).join("\n");
    for (let i = 0; i < 25; i++) {
      expect(joined.match(new RegExp(`イベントID: mix-${i}\\b`, "g"))).toHaveLength(1);
    }
    // Header totals come from the same page list that renders the pages.
    expect(pages[0] && collectComponentText(pages[0]).join("\n")).toContain(`全 25 件`);
    expect(collectComponentText(pages[0] ?? []).join("\n")).toContain(`1/${pages.length} ページ`);
    expect(collectComponentText(pages[pages.length - 1] ?? []).join("\n")).toContain(
      `${pages.length}/${pages.length} ページ`,
    );
  });

  it("splits a single oversized event across pages without dropping content", () => {
    const marker = "TAIL-MARKER-12345";
    const description = `${"あ".repeat(200)}\n`.repeat(60) + marker;
    const events = [makeEvent({ uid: "huge", summary: "Huge", description })];
    const pages = buildCalendarListPages(events, SOURCE_NAMES, NOW);
    expect(pages.length).toBeGreaterThan(1);
    const joined = allEventTexts(pages).join("\n");
    expect(joined).toContain("イベントID: huge");
    expect(joined).toContain(marker);
    // Every page stays inside both budgets.
    for (const page of pages) {
      expect(measureTextChars(page)).toBeLessThanOrEqual(4000);
      expect(page.length).toBeLessThanOrEqual(40);
    }
  });

  it("does not duplicate duplicate-uid events across a page boundary", () => {
    const events = Array.from({ length: CALENDAR_LIST_PAGE_SIZE + 2 }, (_, i) =>
      makeEvent({ uid: "dup-across", summary: `Dup ${i}`, description: "詳細".repeat(200) }),
    );
    const pages = buildCalendarListPages(events, SOURCE_NAMES, NOW);
    const joined = allEventTexts(pages).join("\n");
    expect(joined.match(/イベントID: dup-across/g)).toHaveLength(CALENDAR_LIST_PAGE_SIZE + 2);
  });

  it("returns a single empty-state page for zero events", () => {
    const pages = buildCalendarListPages([], SOURCE_NAMES, NOW);
    expect(pages).toHaveLength(1);
    expect(collectComponentText(pages[0] ?? []).join("\n")).toContain(
      "予定されているイベントはありません",
    );
  });

  it("chains next buttons through every page and disables them at the end", () => {
    const events = Array.from({ length: CALENDAR_LIST_PAGE_SIZE + 1 }, (_, i) =>
      makeEvent({ uid: `chain-${i}`, summary: `Chain ${i}` }),
    );
    const pages = buildCalendarListPages(events, SOURCE_NAMES, NOW);
    expect(pages).toHaveLength(2);
    const serialized = pages.map((p) => JSON.stringify(p));
    // Page 0's next targets page 1; page 1's next is disabled.
    expect(serialized[0]).toContain(calendarListButtonId("next", 1));
    expect(serialized[0]).toContain('"disabled":true'); // prev on page 0
    expect(serialized[1]).toContain(calendarListButtonId("prev", 0));
    // The last page's next button still carries a custom_id (targeting the
    // out-of-range page, which the handler clamps) but is disabled.
    expect(serialized[1]).toContain(calendarListButtonId("next", 2));
    expect(serialized[1]).toMatch(/calendar:list:next:2[\s\S]*"disabled":true/);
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

  it("clears the panel when the cache empties before a page click", async () => {
    const [listener] = captureBinder(fakeService([]));
    const update = vi.fn(async (options?: Record<string, unknown>) => options);
    await listener?.({
      isChatInputCommand: () => false,
      isButton: () => true,
      customId: calendarListButtonId("next", 1),
      update,
      reply: vi.fn(async (options?: Record<string, unknown>) => options),
    });
    expect(update).toHaveBeenCalledWith({ components: [] });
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
