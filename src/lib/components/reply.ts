import type { APICollapsibleItem, APIMessageTopLevelComponent } from "discord-api-types/v10";
import { MessageFlags } from "discord-api-types/v10";

import { collapsibleComponent, collapsibleItem, textDisplayComponent } from "./builders.js";
import { COLLAPSIBLE_ITEM_LABEL_MAX, COMPONENTS_V2_FLAG } from "./constants.js";
import { assertMessageComponentLimit } from "./count.js";

/**
 * Discord caps the combined `content` length of every Text Display in a
 * single message (or modal) at 4000 characters. Layout builders must
 * budget against this total, not per-component.
 */
export const TEXT_DISPLAY_TOTAL_MAX = 4000;

/**
 * Per-section text budget used when pre-chunking collapsible items so a
 * section plus the always-visible header and sibling items can share one
 * message page.
 */
const SECTION_TEXT_BUDGET = 3000;

const COLLAPSIBLE_MAX_ITEMS_PER_COMPONENT = 10;

/**
 * Sum of `content` lengths over every Text Display reachable in the
 * component tree (top level, inside collapsible items, sections,
 * containers).
 */
export function measureTextChars(components: readonly unknown[]): number {
  let total = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (record.type === 10 && typeof record.content === "string") {
      total += record.content.length;
    }
    for (const value of Object.values(record)) {
      if (value !== null && typeof value === "object") walk(value);
    }
  };
  walk(components);
  return total;
}

export type V2Section = {
  /** Collapsible item label (1-100 chars). */
  label: string;
  /** Optional collapsible item description (1-100 chars). */
  description?: string;
  /** Section body rendered as Text Display content. */
  text: string;
};

/**
 * Split `text` into chunks of at most `budget` characters, preferring
 * line boundaries so markdown lists stay readable. A single line longer
 * than the budget is hard-split — information is never dropped.
 */
function chunkText(text: string, budget: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= budget) {
      current = candidate;
      continue;
    }
    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }
    if (line.length <= budget) {
      current = line;
      continue;
    }
    for (let offset = 0; offset < line.length; offset += budget) {
      chunks.push(line.slice(offset, offset + budget));
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.length > 0 ? chunks : [""];
}

/**
 * Expand one section into its collapsible items, splitting oversized
 * bodies into `(i/n)` chunks. Exported so feature paginators (e.g. the
 * calendar list) can plan pages at event granularity using the exact
 * same itemization the renderer uses.
 */
export function sectionToItems(section: V2Section): APICollapsibleItem[] {
  const chunks = chunkText(section.text, SECTION_TEXT_BUDGET);
  const multi = chunks.length > 1;
  return chunks.map((chunk, index) => {
    const suffix = multi ? ` (${index + 1}/${chunks.length})` : "";
    // The `(i/n)` suffix must fit inside the 100-char label cap together
    // with the base label, so the base is truncated to make room.
    const maxBase = COLLAPSIBLE_ITEM_LABEL_MAX - suffix.length;
    const base =
      section.label.length > maxBase
        ? `${section.label.slice(0, Math.max(0, maxBase - 1))}…`
        : section.label;
    return collapsibleItem({
      label: `${base}${suffix}`,
      ...(section.description !== undefined ? { description: section.description } : {}),
      components: [textDisplayComponent(chunk)],
    });
  });
}

/**
 * Build V2 message pages from an always-visible header plus collapsible
 * sections. Pages never exceed the 4000-character Text Display budget or
 * the 40-component message budget; overflow becomes additional pages for
 * `replyV2Pages` to deliver as follow-ups.
 */
export function buildCollapsiblePages(
  header: string,
  sections: readonly V2Section[],
): APIMessageTopLevelComponent[][] {
  const items = sections.flatMap(sectionToItems);
  if (items.length === 0) {
    return [[textDisplayComponent(header)]];
  }

  const pages: APIMessageTopLevelComponent[][] = [];
  let page: APIMessageTopLevelComponent[] = [];
  // The header is pinned to page 0, so its characters are reserved up
  // front; every later page starts with the full budget.
  let pageChars = header.length;
  let collapsibleItems: APICollapsibleItem[] = [];

  const flushCollapsible = (): void => {
    for (
      let offset = 0;
      offset < collapsibleItems.length;
      offset += COLLAPSIBLE_MAX_ITEMS_PER_COMPONENT
    ) {
      page.push(
        collapsibleComponent(
          collapsibleItems.slice(offset, offset + COLLAPSIBLE_MAX_ITEMS_PER_COMPONENT),
        ),
      );
    }
    collapsibleItems = [];
  };
  const flushPage = (): void => {
    flushCollapsible();
    if (page.length > 0) pages.push(page);
    page = [];
    pageChars = 0;
  };

  for (const item of items) {
    const itemChars = measureTextChars(item.components);
    const pageHasContent = page.length > 0 || collapsibleItems.length > 0;
    if (pageChars + itemChars > TEXT_DISPLAY_TOTAL_MAX && pageHasContent) {
      flushPage();
    }
    collapsibleItems.push(item);
    pageChars += itemChars;
  }
  flushPage();

  pages[0] = [textDisplayComponent(header), ...(pages[0] ?? [])];

  for (const components of pages) {
    assertMessageComponentLimit(components);
    const chars = measureTextChars(components);
    if (chars > TEXT_DISPLAY_TOTAL_MAX) {
      throw new RangeError(
        `components-v2: page has ${chars} text display characters, exceeding the ${TEXT_DISPLAY_TOTAL_MAX} limit`,
      );
    }
  }
  return pages;
}

export type V2ReplyInteraction = {
  reply: (options: {
    content?: string;
    components?: readonly APIMessageTopLevelComponent[];
    ephemeral?: boolean;
    flags?: number;
  }) => Promise<unknown>;
  followUp: (options: {
    content?: string;
    components?: readonly APIMessageTopLevelComponent[];
    ephemeral?: boolean;
    flags?: number;
  }) => Promise<unknown>;
};

/**
 * Deliver pre-built V2 pages as an ephemeral (or normal) reply followed
 * by ephemeral follow-ups. Page 1 uses `reply`, subsequent pages use
 * `followUp` so no information is lost when content exceeds one message.
 */
export async function replyV2Pages(
  interaction: V2ReplyInteraction,
  pages: readonly (readonly APIMessageTopLevelComponent[])[],
  options: { ephemeral?: boolean } = {},
): Promise<void> {
  const flags = COMPONENTS_V2_FLAG | (options.ephemeral === false ? 0 : MessageFlags.Ephemeral);
  const [first, ...rest] = pages;
  if (!first) {
    await interaction.reply({ flags, components: [] });
    return;
  }
  await interaction.reply({ flags, components: [...first] });
  for (const page of rest) {
    await interaction.followUp({ flags, components: [...page] });
  }
}
