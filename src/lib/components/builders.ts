import {
  type APIActionRowComponent,
  type APICollapsibleComponent,
  type APICollapsibleItem,
  type APIColorPickerComponent,
  type APIComponentInCollapsibleItem,
  type APIComponentInContainer,
  type APIComponentInLabel,
  type APIComponentInMessageActionRow,
  type APIContainerComponent,
  type APILabelComponent,
  type APIMenuActionItemComponent,
  type APIMessageComponentEmoji,
  type APIOverflowMenuComponent,
  type APIOverflowMenuGroup,
  type APISectionAccessoryComponent,
  type APISectionComponent,
  type APITextDisplayComponent,
  type APIThumbnailComponent,
  type APIUnfurledMediaItem,
  ComponentType,
  MenuActionItemStyle,
  type ThumbnailSize,
} from "discord-api-types/v10";

import {
  COLLAPSIBLE_ITEM_DESCRIPTION_MAX,
  COLLAPSIBLE_ITEM_LABEL_MAX,
  COLLAPSIBLE_ITEM_MIN_CHILDREN,
  COLLAPSIBLE_MAX_ITEMS,
  COLLAPSIBLE_MIN_ITEMS,
  COLOR_PICKER_MAX,
  COLOR_PICKER_MIN,
  CUSTOM_ID_MAX,
  CUSTOM_ID_MIN,
  LABEL_DESCRIPTION_MAX,
  LABEL_TEXT_MAX,
  MENU_ACTION_ITEM_DESCRIPTION_MAX,
  MENU_ACTION_ITEM_LABEL_MAX,
  MENU_ACTION_ITEM_URL_MAX,
  OVERFLOW_MENU_GROUP_LABEL_MAX,
  OVERFLOW_MENU_MAX_GROUPS,
  OVERFLOW_MENU_MAX_ITEMS_PER_GROUP,
  OVERFLOW_MENU_MAX_ITEMS_TOTAL,
  OVERFLOW_MENU_MIN_GROUPS,
} from "./constants.js";

/**
 * A plain API component or anything that serializes to one (discord.js
 * builders, our own builders). Resolved once at build time so feature
 * code can mix SDK builders and this boundary freely.
 */
export type ApiJson<T> = T | { toJSON(): T };

function resolve<T>(input: ApiJson<T>): T {
  return typeof (input as { toJSON?: unknown }).toJSON === "function"
    ? (input as { toJSON(): T }).toJSON()
    : (input as T);
}

function assertInRange(value: number, min: number, max: number, name: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`components-v2: ${name} must be an integer in [${min}, ${max}]`);
  }
}

function assertTextLength(value: string, min: number, max: number, name: string): void {
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new RangeError(`components-v2: ${name} must be a string of ${min}-${max} characters`);
  }
}

function assertOptionalTextLength(
  value: string | undefined,
  min: number,
  max: number,
  name: string,
): void {
  if (value !== undefined) assertTextLength(value, min, max, name);
}

function assertCustomId(customId: string): void {
  assertTextLength(customId, CUSTOM_ID_MIN, CUSTOM_ID_MAX, "custom_id");
}

// ---------------------------------------------------------------------------
// Content components used inside V2 layouts
// ---------------------------------------------------------------------------

export function textDisplayComponent(content: string): APITextDisplayComponent {
  return { type: ComponentType.TextDisplay, content };
}

export type ThumbnailComponentInput = {
  /** Media url or `attachment://<filename>` reference. */
  url: string;
  description?: string | null;
  spoiler?: boolean;
  /** Preview size (0-4). Omit to let Discord pick the default. */
  size?: ThumbnailSize;
};

export function thumbnailComponent(input: ThumbnailComponentInput): APIThumbnailComponent {
  const media: APIUnfurledMediaItem = { url: input.url };
  const component: APIThumbnailComponent = {
    type: ComponentType.Thumbnail,
    media,
  };
  if (input.description !== undefined) component.description = input.description;
  if (input.spoiler !== undefined) component.spoiler = input.spoiler;
  if (input.size !== undefined) {
    assertInRange(input.size, 0, 4, "thumbnail size");
    component.size = input.size;
  }
  return component;
}

export type SectionComponentInput = {
  /** One to three text display components. */
  components: readonly ApiJson<APITextDisplayComponent>[];
  accessory: ApiJson<APISectionAccessoryComponent>;
};

export function sectionComponent(input: SectionComponentInput): APISectionComponent {
  const components = input.components.map(resolve);
  if (components.length < 1 || components.length > 3) {
    throw new RangeError("components-v2: a section requires 1-3 text display components");
  }
  for (const component of components) {
    if (component.type !== ComponentType.TextDisplay) {
      throw new TypeError(
        `components-v2: section children must be text displays, got type ${component.type}`,
      );
    }
  }
  return {
    type: ComponentType.Section,
    components,
    accessory: resolve(input.accessory),
  };
}

// ---------------------------------------------------------------------------
// Collapsible (24)
// ---------------------------------------------------------------------------

export type CollapsibleItemInput = {
  label: string;
  description?: string;
  expanded?: boolean;
  components: readonly ApiJson<APIComponentInCollapsibleItem>[];
};

export function collapsibleItem(input: CollapsibleItemInput): APICollapsibleItem {
  assertTextLength(input.label, 1, COLLAPSIBLE_ITEM_LABEL_MAX, "collapsible item label");
  assertOptionalTextLength(
    input.description,
    1,
    COLLAPSIBLE_ITEM_DESCRIPTION_MAX,
    "collapsible item description",
  );
  const components = input.components.map(resolve);
  if (components.length < COLLAPSIBLE_ITEM_MIN_CHILDREN) {
    throw new RangeError(
      `components-v2: a collapsible item requires at least ${COLLAPSIBLE_ITEM_MIN_CHILDREN} component`,
    );
  }
  const item: APICollapsibleItem = {
    label: input.label,
    components,
  };
  if (input.description !== undefined) item.description = input.description;
  if (input.expanded !== undefined) item.expanded = input.expanded;
  return item;
}

export function collapsibleComponent(
  items: readonly ApiJson<APICollapsibleItem>[],
): APICollapsibleComponent {
  const resolved = items.map(resolve);
  assertInRange(resolved.length, COLLAPSIBLE_MIN_ITEMS, COLLAPSIBLE_MAX_ITEMS, "collapsible items");
  return { type: ComponentType.Collapsible, items: resolved };
}

// ---------------------------------------------------------------------------
// Overflow Menu (25) + Menu Action Item (26)
// ---------------------------------------------------------------------------

export type MenuActionItemInput = {
  label: string;
  description?: string;
  emoji?: APIMessageComponentEmoji;
  disabled?: boolean;
} & (
  | {
      /** Interactive item — sends a `component_type: 26` interaction. */
      customId: string;
      style?: MenuActionItemStyle.Default | MenuActionItemStyle.Danger;
    }
  | {
      /** Link item — navigates to `url`, never sends an interaction. */
      url: string;
      style?: MenuActionItemStyle.Link;
    }
);

export function menuActionItem(input: MenuActionItemInput): APIMenuActionItemComponent {
  assertTextLength(input.label, 1, MENU_ACTION_ITEM_LABEL_MAX, "menu action item label");
  assertOptionalTextLength(
    input.description,
    1,
    MENU_ACTION_ITEM_DESCRIPTION_MAX,
    "menu action item description",
  );

  const base = {
    type: ComponentType.MenuActionItem as const,
    label: input.label,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.emoji !== undefined ? { emoji: input.emoji } : {}),
    ...(input.disabled !== undefined ? { disabled: input.disabled } : {}),
  };

  if ("customId" in input) {
    assertCustomId(input.customId);
    return {
      ...base,
      custom_id: input.customId,
      style: input.style ?? MenuActionItemStyle.Default,
    };
  }

  if (
    typeof input.url !== "string" ||
    input.url.length < 1 ||
    input.url.length > MENU_ACTION_ITEM_URL_MAX
  ) {
    throw new RangeError(
      `components-v2: menu action item url must be a string of 1-${MENU_ACTION_ITEM_URL_MAX} characters`,
    );
  }
  return {
    ...base,
    url: input.url,
    style: MenuActionItemStyle.Link,
  };
}

export type OverflowMenuGroupInput = {
  label?: string;
  items: readonly ApiJson<APIMenuActionItemComponent>[];
};

export function overflowMenuGroup(input: OverflowMenuGroupInput): APIOverflowMenuGroup {
  assertOptionalTextLength(input.label, 1, OVERFLOW_MENU_GROUP_LABEL_MAX, "overflow group label");
  const components = input.items.map(resolve);
  assertInRange(components.length, 1, OVERFLOW_MENU_MAX_ITEMS_PER_GROUP, "overflow group items");
  const group: APIOverflowMenuGroup = { components };
  if (input.label !== undefined) group.label = input.label;
  return group;
}

export function overflowMenuComponent(
  groups: readonly ApiJson<APIOverflowMenuGroup>[],
): APIOverflowMenuComponent {
  const resolved = groups.map(resolve);
  assertInRange(
    resolved.length,
    OVERFLOW_MENU_MIN_GROUPS,
    OVERFLOW_MENU_MAX_GROUPS,
    "overflow groups",
  );
  const totalItems = resolved.reduce((sum, group) => sum + group.components.length, 0);
  if (totalItems > OVERFLOW_MENU_MAX_ITEMS_TOTAL) {
    throw new RangeError(
      `components-v2: an overflow menu supports at most ${OVERFLOW_MENU_MAX_ITEMS_TOTAL} items across all groups`,
    );
  }
  return { type: ComponentType.OverflowMenu, groups: resolved };
}

// ---------------------------------------------------------------------------
// Action Row / Section hosts for interactive V2 components
// ---------------------------------------------------------------------------

/**
 * Action Row that can host buttons and overflow menus (V2 messages only).
 * Select menus are rejected here — this helper targets the overflow-menu
 * use case; use discord.js builders for legacy select rows.
 */
export function actionRowComponent(
  components: readonly ApiJson<APIComponentInMessageActionRow>[],
): APIActionRowComponent<APIComponentInMessageActionRow> {
  const resolved = components.map(resolve);
  if (resolved.length < 1 || resolved.length > 5) {
    throw new RangeError("components-v2: an action row requires 1-5 components");
  }
  for (const component of resolved) {
    if (component.type !== ComponentType.Button && component.type !== ComponentType.OverflowMenu) {
      throw new TypeError(
        `components-v2: this action row only hosts buttons and overflow menus, got type ${component.type}`,
      );
    }
  }
  return { type: ComponentType.ActionRow, components: resolved };
}

// ---------------------------------------------------------------------------
// Modal components (Label + Color Picker)
// ---------------------------------------------------------------------------

export type ColorPickerComponentInput = {
  customId: string;
  /** Defaults to `true` per the API contract; pass `false` for optional colors. */
  required?: boolean;
  /** Pre-selected color as a 24-bit RGB integer (0x000000-0xFFFFFF). */
  default?: number;
};

export function colorPickerComponent(input: ColorPickerComponentInput): APIColorPickerComponent {
  assertCustomId(input.customId);
  const component: APIColorPickerComponent = {
    type: ComponentType.ColorPicker,
    custom_id: input.customId,
  };
  if (input.required !== undefined) component.required = input.required;
  if (input.default !== undefined) {
    assertInRange(input.default, COLOR_PICKER_MIN, COLOR_PICKER_MAX, "color picker default");
    component.default = input.default;
  }
  return component;
}

export type LabelComponentInput = {
  /** Label text; max 45 characters. */
  label: string;
  /** Optional description; max 100 characters. */
  description?: string;
  /** The wrapped component (color picker, text input, select, ...). */
  component: ApiJson<APIComponentInLabel>;
};

export function labelComponent(input: LabelComponentInput): APILabelComponent {
  assertTextLength(input.label, 1, LABEL_TEXT_MAX, "label text");
  assertOptionalTextLength(input.description, 1, LABEL_DESCRIPTION_MAX, "label description");
  const component: APILabelComponent = {
    type: ComponentType.Label,
    label: input.label,
    component: resolve(input.component),
  };
  if (input.description !== undefined) component.description = input.description;
  return component;
}

// ---------------------------------------------------------------------------
// Container (accent-colored card)
// ---------------------------------------------------------------------------

const CONTAINER_CHILD_TYPES: ReadonlySet<number> = new Set([
  ComponentType.ActionRow,
  ComponentType.Collapsible,
  ComponentType.File,
  ComponentType.MediaGallery,
  ComponentType.Section,
  ComponentType.Separator,
  ComponentType.TextDisplay,
]);

export type ContainerComponentInput = {
  /** Child components; must be container-legal types. */
  components: readonly ApiJson<APIComponentInContainer>[];
  /**
   * Accent color as a 24-bit RGB integer (`0x000000`-`0xFFFFFF`). Omit
   * for the container default; `0` (black) is a valid explicit color.
   */
  accentColor?: number;
  /** Marks the container content as a spoiler. */
  spoiler?: boolean;
};

export function containerComponent(input: ContainerComponentInput): APIContainerComponent {
  if (input.components.length === 0) {
    throw new RangeError("components-v2: a container requires at least one child component");
  }
  const children = input.components.map(resolve);
  for (const child of children) {
    if (!CONTAINER_CHILD_TYPES.has(child.type)) {
      throw new TypeError(`components-v2: containers cannot host component type ${child.type}`);
    }
  }
  const component: APIContainerComponent = {
    type: ComponentType.Container,
    components: children,
  };
  if (input.accentColor !== undefined) {
    assertInRange(input.accentColor, COLOR_PICKER_MIN, COLOR_PICKER_MAX, "container accent color");
    component.accent_color = input.accentColor;
  }
  if (input.spoiler !== undefined) component.spoiler = input.spoiler;
  return component;
}
