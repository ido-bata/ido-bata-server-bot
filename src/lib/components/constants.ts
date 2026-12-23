import { MessageFlags } from "discord-api-types/v10";

/**
 * Discord Components V2 compatibility boundary.
 *
 * discord.js 14.28.x / @discordjs/builders 1.15.x ship builders for the
 * V2 layout components released earlier (Container, Section, Text
 * Display, Thumbnail, Separator, Media Gallery, File, Label and the new
 * modal primitives), but the 2026-12-17 extensions — Collapsible (24),
 * Overflow Menu (25), Menu Action Item (26), Color Picker (28) and the
 * Thumbnail `size` field — have no SDK builders and, for Menu Action
 * Item interactions, no SDK interaction class (discord.js drops
 * `component_type: 26` packets in `InteractionCreate`).
 *
 * This module is the minimal typed boundary over the official Discord
 * API for exactly that unsupported surface. It is intentionally NOT a
 * UI framework: every helper returns plain `discord-api-types` JSON that
 * can be passed through discord.js message/interaction payloads, and
 * every constraint enforced here mirrors the published component
 * reference so invalid payloads fail before they reach the API.
 */

/** `1 << 15` — required on every message that uses V2 components. */
export const COMPONENTS_V2_FLAG = MessageFlags.IsComponentsV2;

/** Maximum total components in a single V2 message. */
export const MAX_MESSAGE_COMPONENTS = 40;

export const COLLAPSIBLE_MIN_ITEMS = 1;
export const COLLAPSIBLE_MAX_ITEMS = 10;
export const COLLAPSIBLE_ITEM_LABEL_MAX = 100;
export const COLLAPSIBLE_ITEM_DESCRIPTION_MAX = 100;
export const COLLAPSIBLE_ITEM_MIN_CHILDREN = 1;

export const OVERFLOW_MENU_MIN_GROUPS = 1;
export const OVERFLOW_MENU_MAX_GROUPS = 8;
export const OVERFLOW_MENU_MAX_ITEMS_PER_GROUP = 8;
export const OVERFLOW_MENU_MAX_ITEMS_TOTAL = 8;
export const OVERFLOW_MENU_GROUP_LABEL_MAX = 80;

export const MENU_ACTION_ITEM_LABEL_MAX = 80;
export const MENU_ACTION_ITEM_DESCRIPTION_MAX = 100;
export const MENU_ACTION_ITEM_URL_MAX = 512;

export const CUSTOM_ID_MIN = 1;
export const CUSTOM_ID_MAX = 100;

export const LABEL_TEXT_MAX = 45;
export const LABEL_DESCRIPTION_MAX = 100;

/** Color Picker values are 24-bit RGB integers; `0` (black) is valid. */
export const COLOR_PICKER_MIN = 0;
export const COLOR_PICKER_MAX = 0xffffff;

export const MENU_ACTION_ITEM_COMPONENT_TYPE = 26;
