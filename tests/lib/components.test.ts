import { ComponentType, MenuActionItemStyle, ThumbnailSize } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";

import {
  type ApiJson,
  actionRowComponent,
  type CollapsibleItemInput,
  type ColorPickerComponentInput,
  collapsibleComponent,
  collapsibleItem,
  colorPickerComponent,
  type LabelComponentInput,
  labelComponent,
  type MenuActionItemInput,
  menuActionItem,
  type OverflowMenuGroupInput,
  overflowMenuComponent,
  overflowMenuGroup,
  type SectionComponentInput,
  sectionComponent,
  type ThumbnailComponentInput,
  textDisplayComponent,
  thumbnailComponent,
} from "../../src/lib/components/builders.js";
import {
  COLLAPSIBLE_MAX_ITEMS,
  COMPONENTS_V2_FLAG,
  MAX_MESSAGE_COMPONENTS,
  MENU_ACTION_ITEM_COMPONENT_TYPE,
  OVERFLOW_MENU_MAX_ITEMS_TOTAL,
} from "../../src/lib/components/constants.js";
import {
  assertMessageComponentLimit,
  countMessageComponents,
} from "../../src/lib/components/count.js";
import {
  createMenuActionItemDispatcher,
  type MenuActionItemDispatcher,
  type MenuActionItemDispatcherOptions,
  type MenuActionItemGatewayPacket,
  type MenuActionItemHandler,
  type MenuActionItemInteraction,
  type MenuActionItemInteractionData,
  type MenuActionItemReplyOptions,
} from "../../src/lib/components/menu-action.js";
import {
  getColorPickerValue,
  type ModalFieldsLike,
} from "../../src/lib/components/modal-fields.js";
import {
  buildCollapsiblePages,
  measureTextChars,
  replyV2Pages,
  TEXT_DISPLAY_TOTAL_MAX,
  type V2Section,
} from "../../src/lib/components/reply.js";

describe("components-v2 public contract", () => {
  it("exposes the V2 flag and documented limits", () => {
    expect(COMPONENTS_V2_FLAG).toBe(32768);
    expect(MAX_MESSAGE_COMPONENTS).toBe(40);
    expect(COLLAPSIBLE_MAX_ITEMS).toBe(10);
    expect(MENU_ACTION_ITEM_COMPONENT_TYPE).toBe(26);
    expect(OVERFLOW_MENU_MAX_ITEMS_TOTAL).toBe(8);
  });

  it("mixes builder-produced JSON with raw API objects through ApiJson", () => {
    const viaBuilder = { toJSON: () => textDisplayComponent("from builder") };
    const collapsible: CollapsibleItemInput = {
      label: "mixed",
      components: [viaBuilder as ApiJson<ReturnType<typeof textDisplayComponent>>],
    };
    expect(collapsibleItem(collapsible).components[0]).toMatchObject({ content: "from builder" });

    const picker: ColorPickerComponentInput = { customId: "c", required: false };
    const label: LabelComponentInput = { label: "L", component: colorPickerComponent(picker) };
    expect(label.component).toMatchObject({ type: ComponentType.ColorPicker });

    const thumb: ThumbnailComponentInput = { url: "https://x", size: 2 };
    const section: SectionComponentInput = {
      components: [textDisplayComponent("t")],
      accessory: thumbnailComponent(thumb),
    };
    expect(section.accessory).toMatchObject({ type: ComponentType.Thumbnail });

    const group: OverflowMenuGroupInput = {
      items: [menuActionItem({ customId: "a:b", label: "x" })],
    };
    expect(overflowMenuGroup(group).components[0]).toMatchObject({ custom_id: "a:b" });

    const menuItem: MenuActionItemInput = { customId: "a:b", label: "x", description: "d" };
    expect(menuActionItem(menuItem).description).toBe("d");
  });
});

describe("components-v2 builders", () => {
  it("serializes a collapsible with typed items and children", () => {
    const component = collapsibleComponent([
      collapsibleItem({
        label: "Details",
        description: "Extra info",
        expanded: true,
        components: [textDisplayComponent("hello **world**")],
      }),
      { label: "Second", components: [textDisplayComponent("more")] },
    ]);

    expect(component).toEqual({
      type: ComponentType.Collapsible,
      items: [
        {
          label: "Details",
          description: "Extra info",
          expanded: true,
          components: [{ type: ComponentType.TextDisplay, content: "hello **world**" }],
        },
        {
          label: "Second",
          components: [{ type: ComponentType.TextDisplay, content: "more" }],
        },
      ],
    });
  });

  it("rejects collapsibles outside the 1-10 item range", () => {
    expect(() => collapsibleComponent([])).toThrow();
    const tooMany = Array.from({ length: 11 }, (_, i) =>
      collapsibleItem({ label: `i${i}`, components: [textDisplayComponent("x")] }),
    );
    expect(() => collapsibleComponent(tooMany)).toThrow();
  });

  it("rejects collapsible items without children or with oversized labels", () => {
    expect(() => collapsibleItem({ label: "empty", components: [] })).toThrow();
    expect(() =>
      collapsibleItem({ label: "x".repeat(101), components: [textDisplayComponent("x")] }),
    ).toThrow();
  });

  it("serializes an overflow menu with grouped action items", () => {
    const menu = overflowMenuComponent([
      overflowMenuGroup({
        label: "Session",
        items: [
          menuActionItem({
            customId: "tk:pause",
            label: "Pause",
            style: MenuActionItemStyle.Default,
          }),
          menuActionItem({
            customId: "tk:skip",
            label: "Skip",
            style: MenuActionItemStyle.Danger,
            disabled: true,
          }),
        ],
      }),
      overflowMenuGroup({
        items: [menuActionItem({ url: "https://example.com", label: "Docs" })],
      }),
    ]);

    expect(menu).toEqual({
      type: ComponentType.OverflowMenu,
      groups: [
        {
          label: "Session",
          components: [
            {
              type: ComponentType.MenuActionItem,
              label: "Pause",
              custom_id: "tk:pause",
              style: MenuActionItemStyle.Default,
            },
            {
              type: ComponentType.MenuActionItem,
              label: "Skip",
              custom_id: "tk:skip",
              style: MenuActionItemStyle.Danger,
              disabled: true,
            },
          ],
        },
        {
          components: [
            {
              type: ComponentType.MenuActionItem,
              label: "Docs",
              url: "https://example.com",
              style: MenuActionItemStyle.Link,
            },
          ],
        },
      ],
    });
    // Link items must not carry custom_id; interactive items must not carry url.
    const linkItem = menu.groups[1]?.components[0];
    expect(linkItem).not.toHaveProperty("custom_id");
    expect(menu.groups[0]?.components[0]).not.toHaveProperty("url");
  });

  it("enforces overflow menu group/item limits", () => {
    const item = menuActionItem({ customId: "a:b", label: "x" });
    expect(() => overflowMenuComponent([])).toThrow();
    expect(() =>
      overflowMenuComponent(Array.from({ length: 9 }, () => overflowMenuGroup({ items: [item] }))),
    ).toThrow();
    expect(() =>
      overflowMenuComponent([overflowMenuGroup({ items: Array.from({ length: 9 }, () => item) })]),
    ).toThrow();
    // 8 groups x 1 item is fine; the 8-item total cap binds across groups.
    expect(() =>
      overflowMenuComponent([
        overflowMenuGroup({ items: Array.from({ length: 4 }, () => item) }),
        overflowMenuGroup({ items: Array.from({ length: 4 }, () => item) }),
      ]),
    ).not.toThrow();
    expect(() =>
      overflowMenuComponent([
        overflowMenuGroup({ items: Array.from({ length: 5 }, () => item) }),
        overflowMenuGroup({ items: Array.from({ length: 5 }, () => item) }),
      ]),
    ).toThrow();
  });

  it("validates menu action item custom_id / url exclusivity and lengths", () => {
    expect(() => menuActionItem({ customId: "", label: "x" })).toThrow();
    expect(() => menuActionItem({ customId: "x".repeat(101), label: "x" })).toThrow();
    expect(() => menuActionItem({ url: "", label: "x" })).toThrow();
    expect(() => menuActionItem({ url: `https://e.co/${"a".repeat(600)}`, label: "x" })).toThrow();
    expect(() => menuActionItem({ label: "x".repeat(81), customId: "a" })).toThrow();
    // Runtime JS callers bypassing the union type still fail closed.
    expect(() => menuActionItem({ label: "x" } as never)).toThrow();
  });

  it("hosts an overflow menu inside an action row", () => {
    const row = actionRowComponent([
      overflowMenuComponent([
        overflowMenuGroup({ items: [menuActionItem({ customId: "p:a", label: "Act" })] }),
      ]),
    ]);
    expect(row.type).toBe(ComponentType.ActionRow);
    expect(row.components[0]?.type).toBe(ComponentType.OverflowMenu);
    expect(() => actionRowComponent([textDisplayComponent("nope") as never])).toThrow();
  });

  it("serializes section + sized thumbnail for the now-playing card shape", () => {
    const section = sectionComponent({
      components: [textDisplayComponent("**Song**\nArtist — Album")],
      accessory: thumbnailComponent({
        url: "https://i.scdn.co/image/abc",
        size: ThumbnailSize.MediumResponsive,
        description: "Album art",
      }),
    });
    expect(section.type).toBe(ComponentType.Section);
    expect(section.accessory).toMatchObject({
      type: ComponentType.Thumbnail,
      size: ThumbnailSize.MediumResponsive,
    });
  });

  it("serializes label-wrapped color pickers for modals", () => {
    const label = labelComponent({
      label: "Accent color",
      description: "Optional",
      component: colorPickerComponent({ customId: "accent", required: false }),
    });
    expect(label).toEqual({
      type: ComponentType.Label,
      label: "Accent color",
      description: "Optional",
      component: { type: ComponentType.ColorPicker, custom_id: "accent", required: false },
    });
    expect(() => colorPickerComponent({ customId: "c", default: 0x1000000 })).toThrow();
    expect(() => colorPickerComponent({ customId: "c", default: -1 })).toThrow();
    expect(() => colorPickerComponent({ customId: "c", default: 0 })).not.toThrow();
  });
});

describe("countMessageComponents", () => {
  it("counts every typed node but not structural wrappers", () => {
    const components = [
      textDisplayComponent("title"),
      collapsibleComponent([
        collapsibleItem({
          label: "a",
          components: [textDisplayComponent("x"), textDisplayComponent("y")],
        }),
        collapsibleItem({ label: "b", components: [textDisplayComponent("z")] }),
      ]),
      actionRowComponent([
        overflowMenuComponent([
          overflowMenuGroup({
            items: [
              menuActionItem({ customId: "a:1", label: "one" }),
              menuActionItem({ customId: "a:2", label: "two" }),
            ],
          }),
        ]),
      ]),
    ];
    // text display (1) + collapsible (1) + 3 children + action row (1) + overflow (1) + 2 items = 9
    expect(countMessageComponents(components)).toBe(9);
    expect(() => assertMessageComponentLimit(components)).not.toThrow();
  });

  it("throws beyond the 40 component budget", () => {
    const components = Array.from({ length: 41 }, (_, i) => textDisplayComponent(`c${i}`));
    expect(countMessageComponents(components)).toBe(41);
    expect(() => assertMessageComponentLimit(components)).toThrow();
  });
});

describe("buildCollapsiblePages", () => {
  const section = (label: string, text: string): V2Section => ({ label, text });

  it("returns a single header-only page when there are no sections", () => {
    const pages = buildCollapsiblePages("hello", []);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toHaveLength(1);
    expect(pages[0]?.[0]).toMatchObject({ type: ComponentType.TextDisplay, content: "hello" });
  });

  it("puts the header on page 0 followed by collapsible sections", () => {
    const pages = buildCollapsiblePages("header", [
      section("one", "first"),
      section("two", "second"),
    ]);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.[0]).toMatchObject({ type: ComponentType.TextDisplay, content: "header" });
    const collapsible = pages[0]?.[1];
    expect(collapsible).toMatchObject({ type: ComponentType.Collapsible });
    const items = (collapsible as { items: { label: string }[] }).items;
    expect(items.map((item) => item.label)).toEqual(["one", "two"]);
  });

  it("splits into multiple collapsibles past 10 items on one page", () => {
    const sections = Array.from({ length: 12 }, (_, i) => section(`s${i}`, `body ${i}`));
    const pages = buildCollapsiblePages("header", sections);
    expect(pages).toHaveLength(1);
    const collapsibles = pages[0]?.filter(
      (component) => component.type === ComponentType.Collapsible,
    );
    expect(collapsibles).toHaveLength(2);
    const first = collapsibles?.[0] as { items: unknown[] };
    const second = collapsibles?.[1] as { items: unknown[] };
    expect(first.items).toHaveLength(10);
    expect(second.items).toHaveLength(2);
  });

  it("chunks oversized section text and labels the parts", () => {
    const pages = buildCollapsiblePages("header", [section("big", `line\n${"x".repeat(3500)}`)]);
    const collapsible = pages[0]?.[1] as { items: { label: string }[] };
    const labels = collapsible.items.map((item) => item.label);
    expect(labels.length).toBeGreaterThan(1);
    expect(labels[0]).toBe("big (1/3)");
    for (const page of pages) {
      expect(measureTextChars(page)).toBeLessThanOrEqual(TEXT_DISPLAY_TOTAL_MAX);
    }
  });

  it("paginates when sections exceed the 4000-char text budget", () => {
    // Two ~3000-char sections cannot share a page with the header.
    const pages = buildCollapsiblePages("header", [
      section("a", "a".repeat(2900)),
      section("b", "b".repeat(2900)),
    ]);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(pages[0]?.[0]).toMatchObject({ content: "header" });
    for (const page of pages) {
      expect(measureTextChars(page)).toBeLessThanOrEqual(TEXT_DISPLAY_TOTAL_MAX);
    }
    // Page 0 reserves header chars; later pages start fresh.
    const page0 = pages[0] ?? [];
    const page1 = pages[1] ?? [];
    expect(measureTextChars(page0)).toBeLessThanOrEqual(TEXT_DISPLAY_TOTAL_MAX);
    expect(measureTextChars(page1)).toBeLessThanOrEqual(TEXT_DISPLAY_TOTAL_MAX);
  });

  it("throws when the pinned header alone exceeds the text budget", () => {
    expect(() =>
      buildCollapsiblePages("h".repeat(TEXT_DISPLAY_TOTAL_MAX + 1), [section("a", "x")]),
    ).toThrow(RangeError);
  });
});

describe("replyV2Pages", () => {
  type Captured = { flags?: number; components?: readonly unknown[] };
  function fakeInteraction() {
    const replies: Captured[] = [];
    const followUps: Captured[] = [];
    return {
      replies,
      followUps,
      interaction: {
        reply: vi.fn(async (options: Captured) => {
          replies.push(options);
        }),
        followUp: vi.fn(async (options: Captured) => {
          followUps.push(options);
        }),
      },
    };
  }

  it("replies once with the V2 flag for a single page", async () => {
    const { interaction, replies, followUps } = fakeInteraction();
    await replyV2Pages(interaction, buildCollapsiblePages("hi", []), { ephemeral: true });
    expect(replies).toHaveLength(1);
    expect(followUps).toHaveLength(0);
    expect(replies[0]?.flags).toBe(COMPONENTS_V2_FLAG | 64);
  });

  it("sends overflow pages as ephemeral follow-ups", async () => {
    const { interaction, replies, followUps } = fakeInteraction();
    const pages = buildCollapsiblePages("header", [
      { label: "a", text: "a".repeat(2900) },
      { label: "b", text: "b".repeat(2900) },
    ]);
    await replyV2Pages(interaction, pages, { ephemeral: true });
    expect(replies).toHaveLength(1);
    expect(followUps).toHaveLength(pages.length - 1);
    for (const call of followUps) {
      expect(call.flags).toBe(COMPONENTS_V2_FLAG | 64);
    }
  });
});

describe("getColorPickerValue", () => {
  const fields = (type: number, value: unknown): ModalFieldsLike => ({
    getField: (customId: string) => (customId === "accent" ? { type, value } : undefined),
  });

  it("returns the integer color, null for unset, and 0 for black", () => {
    expect(getColorPickerValue(fields(ComponentType.ColorPicker, 0x57f287), "accent")).toBe(
      0x57f287,
    );
    expect(getColorPickerValue(fields(ComponentType.ColorPicker, null), "accent")).toBeNull();
    expect(getColorPickerValue(fields(ComponentType.ColorPicker, 0), "accent")).toBe(0);
  });

  it("rejects wrong types, missing fields, and out-of-range values", () => {
    expect(() => getColorPickerValue(fields(ComponentType.TextInput, "red"), "accent")).toThrow();
    expect(() => getColorPickerValue(fields(ComponentType.ColorPicker, "red"), "accent")).toThrow();
    expect(() =>
      getColorPickerValue(fields(ComponentType.ColorPicker, 0x1000000), "accent"),
    ).toThrow();
    expect(() => getColorPickerValue(fields(ComponentType.ColorPicker, -1), "accent")).toThrow();
    expect(() => getColorPickerValue(fields(ComponentType.ColorPicker, 5), "missing")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Menu Action Item interaction boundary
// ---------------------------------------------------------------------------

function menuActionPacket(overrides: Record<string, unknown> = {}): MenuActionItemGatewayPacket {
  const interaction: MenuActionItemInteractionData = {
    id: "999",
    application_id: "app1",
    type: 3, // InteractionType.MessageComponent
    token: "tok",
    version: 1,
    channel_id: "chan1",
    guild_id: "guild1",
    user: { id: "user1", username: "tester" } as never,
    data: { component_type: 26, custom_id: "tk:panel:pause", id: 7 },
    ...overrides,
  };
  return { t: "INTERACTION_CREATE", d: interaction };
}

function fakeClient() {
  return {
    rest: {
      post: vi.fn().mockResolvedValue({}),
      patch: vi.fn().mockResolvedValue({}),
      get: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
  };
}

describe("menu action item dispatcher", () => {
  it("routes a component_type 26 packet to the owning prefix handler exactly once", async () => {
    const client = fakeClient();
    const dispatcher: MenuActionItemDispatcher = createMenuActionItemDispatcher(client as never);
    const handler = vi.fn(async (interaction: MenuActionItemInteraction) => {
      await interaction.update({ components: [textDisplayComponent("paused")] });
    });
    dispatcher.register("tk:panel:", handler);

    const handled = await dispatcher.handlePacket(menuActionPacket() as never);
    expect(handled).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    const interaction = handler.mock.calls[0]?.[0] as MenuActionItemInteraction;
    expect(interaction.customId).toBe("tk:panel:pause");
    expect(interaction.userId).toBe("user1");
    expect(interaction.guildId).toBe("guild1");
    expect(interaction.componentId).toBe(7);
    expect(client.rest.post).toHaveBeenCalledWith(
      "/interactions/999/tok/callback",
      expect.objectContaining({
        auth: false,
        body: expect.objectContaining({ type: 7 }),
      }),
    );
  });

  it("ignores packets discord.js already handles and unknown custom_ids", async () => {
    const client = fakeClient();
    const dispatcher = createMenuActionItemDispatcher(client as never);
    const handler: MenuActionItemHandler = vi.fn();
    dispatcher.register("tk:", handler);

    // Button interaction — discord.js owns these.
    expect(
      await dispatcher.handlePacket({
        t: "INTERACTION_CREATE",
        d: { type: 3, data: { component_type: 2, custom_id: "tk:x" } },
      } as never),
    ).toBe(false);
    // Modal submit — discord.js owns these.
    expect(
      await dispatcher.handlePacket({ t: "INTERACTION_CREATE", d: { type: 5, data: {} } } as never),
    ).toBe(false);
    // Non-interaction packets.
    expect(await dispatcher.handlePacket({ t: "MESSAGE_CREATE", d: {} } as never)).toBe(false);
    // Unknown menu custom_id — must not be acked.
    expect(
      await dispatcher.handlePacket(
        menuActionPacket({
          data: { component_type: 26, custom_id: "other:thing", id: 1 },
        }) as never,
      ),
    ).toBe(false);
    // Missing custom_id — malformed payload.
    expect(
      await dispatcher.handlePacket(
        menuActionPacket({
          data: { component_type: 26, id: 1 },
        }) as never,
      ),
    ).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    expect(client.rest.post).not.toHaveBeenCalled();
  });

  it("reports handler errors through onError without double-routing", async () => {
    const client = fakeClient();
    const options: MenuActionItemDispatcherOptions = { onError: vi.fn() };
    const onError = options.onError as ReturnType<typeof vi.fn>;
    const dispatcher = createMenuActionItemDispatcher(client as never, options);
    dispatcher.register("tk:", async () => {
      throw new Error("boom");
    });
    dispatcher.register("tk:", vi.fn()); // second route must not also run

    expect(await dispatcher.handlePacket(menuActionPacket() as never)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBeInstanceOf(Object);
  });

  it("supports ephemeral replies and followups through the interaction webhook", async () => {
    const client = fakeClient();
    const dispatcher = createMenuActionItemDispatcher(client as never);
    dispatcher.register("tk:", async (interaction) => {
      const reply: MenuActionItemReplyOptions = { content: "done", flags: 64 };
      await interaction.reply(reply);
      await interaction.followUp({ content: "extra" });
      await interaction.editReply({ content: "edited" });
    });
    await dispatcher.handlePacket(menuActionPacket() as never);

    expect(client.rest.post).toHaveBeenNthCalledWith(
      1,
      "/interactions/999/tok/callback",
      expect.objectContaining({
        body: expect.objectContaining({
          type: 4,
          data: expect.objectContaining({ content: "done", flags: 64 }),
        }),
      }),
    );
    expect(client.rest.post).toHaveBeenNthCalledWith(
      2,
      "/webhooks/app1/tok",
      expect.objectContaining({ auth: false, body: expect.objectContaining({ content: "extra" }) }),
    );
    expect(client.rest.patch).toHaveBeenCalledWith(
      "/webhooks/app1/tok/messages/%40original",
      expect.objectContaining({ auth: false }),
    );
  });
});
