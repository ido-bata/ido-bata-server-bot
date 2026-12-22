import { ButtonBuilder, ButtonStyle } from "discord.js";
import type { APICollapsibleItem, APIMessageTopLevelComponent } from "discord-api-types/v10";

import {
  actionRowComponent,
  collapsibleComponent,
  textDisplayComponent,
} from "../../lib/components/builders.js";
import { assertMessageComponentLimit } from "../../lib/components/count.js";
import {
  measureTextChars,
  sectionToItems,
  TEXT_DISPLAY_TOTAL_MAX,
  type V2Section,
} from "../../lib/components/reply.js";
import type { CalendarEvent } from "./types.js";

const JST_OFFSET_MS = 9 * 60 * 60_000;

/** Events rendered per `/calendar list` page (collapsible max is 10). */
export const CALENDAR_LIST_PAGE_SIZE = 10;

/** Prefix for the prev/next page buttons on the ephemeral list reply. */
export const CALENDAR_LIST_BUTTON_PREFIX = "calendar:list:";

export function calendarListButtonId(direction: "prev" | "next", page: number): string {
  return `${CALENDAR_LIST_BUTTON_PREFIX}${direction}:${page}`;
}

export function parseCalendarListButtonId(
  customId: string,
): { direction: "prev" | "next"; page: number } | null {
  if (!customId.startsWith(CALENDAR_LIST_BUTTON_PREFIX)) return null;
  const rest = customId.slice(CALENDAR_LIST_BUTTON_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const direction = rest.slice(0, separator);
  const page = Number.parseInt(rest.slice(separator + 1), 10);
  if ((direction !== "prev" && direction !== "next") || !Number.isInteger(page) || page < 0) {
    return null;
  }
  return { direction, page };
}

const COLLAPSIBLE_LABEL_MAX = 100;
const COLLAPSIBLE_DESCRIPTION_MAX = 100;
/**
 * Reserved characters for the page header inside the 4000-char Text
 * Display budget. The header carries page numbers and totals, so its
 * exact length varies; 96 chars covers every realistic count.
 */
const HEADER_RESERVE_CHARS = 96;
/**
 * Item budget per page derived from the 40-component message limit:
 * header(1) + items(each holds 1 Text Display) + collapsibles(ceil/10)
 * + nav row(3) must stay ≤ 40, i.e. items + ceil(items/10) ≤ 36.
 */
const MAX_PAGE_ITEMS = 32;
const COLLAPSIBLE_MAX_ITEMS_PER_MESSAGE = 10;
const PAGE_TEXT_BUDGET = TEXT_DISPLAY_TOTAL_MAX - HEADER_RESERVE_CHARS;

function truncate(text: string, length: number): string {
  if (text.length <= length) {
    return text;
  }
  return `${text.slice(0, length - 1)}…`;
}

function isOngoing(event: CalendarEvent, now: Date): boolean {
  if (!event.endAt) return event.startAt.getTime() <= now.getTime();
  return event.startAt.getTime() <= now.getTime() && now.getTime() < event.endAt.getTime();
}

function statusMarkers(event: CalendarEvent, now: Date): string[] {
  const markers: string[] = [];
  if (event.isAllDay) markers.push("終日");
  if (isOngoing(event, now)) markers.push("開催中");
  if (!event.isAllDay && !event.endAt) markers.push("終了時刻なし");
  return markers;
}

function eventCollapsibleLabel(event: CalendarEvent): string {
  const date = formatJstDate(event.startAt);
  const time = event.isAllDay ? "終日" : formatJstTime(event.startAt);
  return truncate(`${date} ${time} ${event.summary}`, COLLAPSIBLE_LABEL_MAX);
}

function eventCollapsibleDescription(
  event: CalendarEvent,
  sourceName: string,
  now: Date,
): string | undefined {
  const markers = [...statusMarkers(event, now), sourceName];
  const description = markers.join(" ・ ");
  return description.length > 0 ? truncate(description, COLLAPSIBLE_DESCRIPTION_MAX) : undefined;
}

function eventDetailText(event: CalendarEvent, sourceName: string): string {
  const lines = [
    `件名: ${event.summary}`,
    `カレンダー: ${sourceName}`,
    `開始: ${formatJstDateTime(event.startAt)}${event.isAllDay ? "（終日）" : ""}`,
  ];
  if (event.endAt) {
    lines.push(`終了: ${formatJstDateTime(event.endAt)}`);
  }
  if (event.location) {
    lines.push(`場所: ${event.location}`);
  }
  if (event.description) {
    // Full description, untruncated: oversized bodies are split into
    // `(i/n)` collapsible chunks by sectionToItems, so nothing is
    // silently dropped.
    lines.push(`説明: ${event.description}`);
  }
  lines.push(`イベントID: ${event.uid}`);
  return lines.join("\n");
}

function listNavRow(page: number, totalPages: number): APIMessageTopLevelComponent {
  return actionRowComponent([
    new ButtonBuilder()
      .setCustomId(calendarListButtonId("prev", page - 1))
      .setLabel("前へ")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0)
      .toJSON(),
    new ButtonBuilder()
      .setCustomId(calendarListButtonId("next", page + 1))
      .setLabel("次へ")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages - 1)
      .toJSON(),
  ]);
}

type EventPackage = {
  items: APICollapsibleItem[];
  chars: number;
};

function packageEvent(
  event: CalendarEvent,
  sourceNames: Map<string, string>,
  now: Date,
): EventPackage {
  const sourceName = sourceNames.get(event.sourceId) ?? event.sourceId;
  const description = eventCollapsibleDescription(event, sourceName, now);
  const section: V2Section = {
    label: eventCollapsibleLabel(event),
    ...(description !== undefined ? { description } : {}),
    text: eventDetailText(event, sourceName),
  };
  const items = sectionToItems(section);
  return { items, chars: items.reduce((sum, item) => sum + measureTextChars(item.components), 0) };
}

/**
 * Single source of truth for `/calendar list` pagination: every target
 * event lands on exactly one page, pages respect BOTH the 10-event cap
 * and the Text Display / component budgets, and no empty page is ever
 * produced. An event whose detail body alone exceeds a page budget is
 * split across pages at item granularity — information is never dropped.
 */
export function buildCalendarListPages(
  events: CalendarEvent[],
  sourceNames: Map<string, string>,
  now: Date = new Date(),
): APIMessageTopLevelComponent[][] {
  if (events.length === 0) {
    return [[textDisplayComponent("予定されているイベントはありません。")]];
  }

  // Defensive sort: callers normally pass `listUpcomingEvents()` output,
  // but the panel contract is start-time order regardless of input order.
  const ordered = [...events].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  const packages = ordered.map((event) => packageEvent(event, sourceNames, now));

  // Greedy event-atomic packing; oversized single events fall back to
  // item-level packing so they still fit.
  const pages: APICollapsibleItem[][] = [];
  let currentItems: APICollapsibleItem[] = [];
  let currentChars = 0;
  let currentEvents = 0;

  const pageFull = (extraChars: number, extraItems: number, extraEvents: number): boolean =>
    currentEvents + extraEvents > CALENDAR_LIST_PAGE_SIZE ||
    currentChars + extraChars > PAGE_TEXT_BUDGET ||
    currentItems.length + extraItems > MAX_PAGE_ITEMS;

  const flush = (): void => {
    if (currentItems.length > 0) {
      pages.push(currentItems);
      currentItems = [];
      currentChars = 0;
      currentEvents = 0;
    }
  };

  const pushItems = (items: APICollapsibleItem[]): void => {
    for (const item of items) {
      const itemChars = measureTextChars(item.components);
      if (pageFull(itemChars, 1, 0)) flush();
      currentItems.push(item);
      currentChars += itemChars;
    }
  };

  for (const pkg of packages) {
    if (!pageFull(pkg.chars, pkg.items.length, 1)) {
      currentItems.push(...pkg.items);
      currentChars += pkg.chars;
      currentEvents += 1;
      continue;
    }
    flush();
    if (!pageFull(pkg.chars, pkg.items.length, 1)) {
      currentItems.push(...pkg.items);
      currentChars += pkg.chars;
      currentEvents += 1;
      continue;
    }
    // The event alone exceeds one page: stream its items across pages.
    currentEvents += 1;
    pushItems(pkg.items);
    flush();
    currentEvents = 0;
  }
  flush();

  const totalPages = pages.length;
  const totalEvents = events.length;
  return pages.map((items, index) => {
    const header = `## 直近の予定（${index + 1}/${totalPages} ページ・全 ${totalEvents} 件）`;
    const components: APIMessageTopLevelComponent[] = [textDisplayComponent(header)];
    for (let offset = 0; offset < items.length; offset += COLLAPSIBLE_MAX_ITEMS_PER_MESSAGE) {
      components.push(
        collapsibleComponent(items.slice(offset, offset + COLLAPSIBLE_MAX_ITEMS_PER_MESSAGE)),
      );
    }
    if (totalPages > 1) {
      components.push(listNavRow(index, totalPages));
    }
    assertMessageComponentLimit(components);
    const chars = measureTextChars(components);
    if (chars > TEXT_DISPLAY_TOTAL_MAX) {
      throw new RangeError(
        `calendar list: page ${index + 1} has ${chars} text display characters, exceeding ${TEXT_DISPLAY_TOTAL_MAX}`,
      );
    }
    return components;
  });
}

/**
 * Build the V2 components for one `/calendar list` page. Page splitting
 * is shared with `buildCalendarListPages` so the rendered page, the page
 * count in the header, and the nav buttons can never disagree.
 */
export function buildEventListComponents(
  events: CalendarEvent[],
  sourceNames: Map<string, string>,
  page: number,
  now: Date = new Date(),
): APIMessageTopLevelComponent[] {
  const pages = buildCalendarListPages(events, sourceNames, now);
  const safePage = Math.min(Math.max(0, page), pages.length - 1);
  return pages[safePage] ?? [];
}

export function listEventsMessage(
  events: CalendarEvent[],
  sourceNames: Map<string, string>,
  now: Date = new Date(),
): string {
  if (events.length === 0) {
    return "予定されているイベントはありません。";
  }

  const lines: string[] = ["## 直近の予定"];
  for (const event of events) {
    lines.push(formatEventLine(event, sourceNames, now));
  }
  return lines.join("\n");
}

export function showEventMessage(event: CalendarEvent, sourceName: string): string {
  const lines = [
    `## ${event.summary}`,
    `カレンダー: ${sourceName}`,
    `開始: ${formatJstDateTime(event.startAt)}${event.isAllDay ? " (終日)" : ""}`,
  ];
  if (event.endAt) {
    lines.push(`終了: ${formatJstDateTime(event.endAt)}`);
  }
  if (event.location) {
    lines.push(`場所: ${event.location}`);
  }
  if (event.description) {
    lines.push(`詳細: ${truncate(event.description, 400)}`);
  }
  return lines.join("\n");
}

function formatEventLine(
  event: CalendarEvent,
  sourceNames: Map<string, string>,
  now: Date,
): string {
  const dateLabel = formatJstDate(event.startAt);
  const timeLabel = event.isAllDay ? "終日" : formatJstTime(event.startAt);
  const endLabel = event.endAt && !event.isAllDay ? `〜${formatJstTime(event.endAt)}` : "";
  const dayOffset = daysFromNow(event.startAt, now);
  const marker = dayOffset === 0 ? "[本日]" : `[${dayOffset}日後]`;
  const sourceLabel = sourceNames.get(event.sourceId) ?? event.sourceId;
  return `- ${marker} ${dateLabel} ${timeLabel}${endLabel ? ` ${endLabel}` : ""} — ${event.summary} (${sourceLabel})`;
}

export function formatJstDateTime(date: Date): string {
  return `${formatJstDate(date)} ${formatJstTime(date)}`;
}

export function formatJstDate(date: Date): string {
  const jst = new Date(date.getTime() + JST_OFFSET_MS);
  const yyyy = jst.getUTCFullYear();
  const mm = (jst.getUTCMonth() + 1).toString().padStart(2, "0");
  const dd = jst.getUTCDate().toString().padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function formatJstTime(date: Date): string {
  const jst = new Date(date.getTime() + JST_OFFSET_MS);
  const hh = jst.getUTCHours().toString().padStart(2, "0");
  const mm = jst.getUTCMinutes().toString().padStart(2, "0");
  return `${hh}:${mm}`;
}

function daysFromNow(target: Date, now: Date): number {
  const startOfNowJst = startOfDayJst(now);
  const startOfTargetJst = startOfDayJst(target);
  return Math.round((startOfTargetJst - startOfNowJst) / (24 * 60 * 60_000));
}

function startOfDayJst(date: Date): number {
  const jst = new Date(date.getTime() + JST_OFFSET_MS);
  jst.setUTCHours(0, 0, 0, 0);
  return jst.getTime() - JST_OFFSET_MS;
}

export function sortByStart(events: CalendarEvent[]): CalendarEvent[] {
  return [...events].sort((left, right) => left.startAt.getTime() - right.startAt.getTime());
}

export function filterUpcoming(
  events: CalendarEvent[],
  options: { now?: Date; sourceIds?: string[] | null; until: Date },
): CalendarEvent[] {
  const now = options.now ?? new Date();
  return events.filter((event) => {
    if (
      event.endAt ? event.endAt.getTime() < now.getTime() : event.startAt.getTime() < now.getTime()
    ) {
      return false;
    }
    if (event.startAt.getTime() > options.until.getTime()) {
      return false;
    }
    if (options.sourceIds && options.sourceIds.length > 0) {
      if (!options.sourceIds.includes(event.sourceId)) {
        return false;
      }
    }
    return true;
  });
}
