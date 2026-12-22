import type { APIMessageTopLevelComponent } from "discord-api-types/v10";

import { containerComponent, textDisplayComponent } from "../../lib/components/builders.js";
import { measureTextChars, TEXT_DISPLAY_TOTAL_MAX } from "../../lib/components/reply.js";

export const ANNOUNCE_TITLE_MAX = 100;
export const ANNOUNCE_BODY_MAX = 3800;

export type AnnounceCardInput = {
  title: string;
  body: string;
  /** 24-bit RGB integer, or `null` for the container default accent. */
  color: number | null;
};

/**
 * The public announcement card: a single accent-colored Container holding
 * a heading Text Display and a body Text Display. Both the preview and
 * the posted message render through this one builder so they can never
 * diverge.
 */
export function buildAnnounceCard(input: AnnounceCardInput): APIMessageTopLevelComponent[] {
  const title = input.title.trim();
  const body = input.body.trim();
  if (title.length === 0 || title.length > ANNOUNCE_TITLE_MAX) {
    throw new RangeError(
      `announce: title must be 1-${ANNOUNCE_TITLE_MAX} characters after trimming`,
    );
  }
  if (body.length === 0 || body.length > ANNOUNCE_BODY_MAX) {
    throw new RangeError(`announce: body must be 1-${ANNOUNCE_BODY_MAX} characters after trimming`);
  }
  const card = containerComponent({
    ...(input.color !== null ? { accentColor: input.color } : {}),
    components: [textDisplayComponent(`## ${title}`), textDisplayComponent(body)],
  });
  if (measureTextChars([card]) > TEXT_DISPLAY_TOTAL_MAX) {
    throw new RangeError("announce: card text exceeds the 4000 character display budget");
  }
  return [card];
}
