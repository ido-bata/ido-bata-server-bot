import "dotenv/config";

import { ButtonBuilder, ButtonStyle, Client, Events, GatewayIntentBits } from "discord.js";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { MessageFlags } from "discord-api-types/v10";

import {
  actionRowComponent,
  collapsibleComponent,
  collapsibleItem,
  colorPickerComponent,
  containerComponent,
  labelComponent,
  menuActionItem,
  overflowMenuComponent,
  overflowMenuGroup,
  sectionComponent,
  textDisplayComponent,
  thumbnailComponent,
} from "../lib/components/builders.js";
import { COMPONENTS_V2_FLAG } from "../lib/components/constants.js";
import { menuActionItemDispatcher } from "../lib/components/menu-action.js";
import { getColorPickerValue } from "../lib/components/modal-fields.js";

/**
 * Real-API verification harness for the Components V2 surface (release
 * 0.4.0 checklist). Posts one V2 smoke message to
 * COMPONENTS_SMOKE_CHANNEL_ID in the test guild, then walks a human
 * through the interactions the mock/serializer tests cannot prove:
 *
 *   1. send    — V2 message with container/section/collapsible/overflow
 *   2. edit    — "ページ 2" button updates the message in place
 *   3. modal   — "色を選ぶ" opens a modal; submitting the Color Picker
 *                returns its 24-bit value through ModalSubmitFields
 *   4. menu    — overflow Menu Action Item (component_type 26) is received
 *                through the raw-packet dispatcher discord.js drops
 *
 * Run: `COMPONENTS_SMOKE_CHANNEL_ID=<channel> bun run smoke:components`
 * Exits 0 when all four checks pass, 1 on timeout (default 10 min).
 */

const CHANNEL_ENV = "COMPONENTS_SMOKE_CHANNEL_ID";
const TIMEOUT_MS = 10 * 60 * 1000;

const IDS = {
  pageButton: "smoke:page",
  colorButton: "smoke:color",
  modalSubmit: "smoke:color:submit",
  colorField: "smoke:color:value",
  menuPrefix: "smoke:menu:",
  menuItem: "smoke:menu:ping",
} as const;

function smokePage(header: string): APIMessageTopLevelComponent[] {
  return [
    textDisplayComponent(header),
    containerComponent({
      accentColor: 0x3498db,
      components: [
        textDisplayComponent("container body — accent color applied"),
        sectionComponent({
          components: [textDisplayComponent("section body with thumbnail accessory")],
          accessory: thumbnailComponent({
            url: "https://cdn.discordapp.com/embed/avatars/0.png",
            description: "default avatar",
          }),
        }),
      ],
    }),
    collapsibleComponent([
      collapsibleItem({
        label: "collapsible A",
        components: [textDisplayComponent("alpha body")],
      }),
      collapsibleItem({
        label: "collapsible B",
        description: "second item",
        components: [textDisplayComponent("beta body")],
      }),
    ]),
    actionRowComponent([
      new ButtonBuilder()
        .setCustomId(IDS.pageButton)
        .setLabel("ページ 2 へ")
        .setStyle(ButtonStyle.Primary)
        .toJSON(),
      new ButtonBuilder()
        .setCustomId(IDS.colorButton)
        .setLabel("色を選ぶ")
        .setStyle(ButtonStyle.Secondary)
        .toJSON(),
    ]),
    actionRowComponent([
      overflowMenuComponent([
        overflowMenuGroup({
          label: "smoke",
          items: [menuActionItem({ label: "ping", customId: IDS.menuItem })],
        }),
      ]),
    ]),
  ];
}

const colorModal = {
  custom_id: IDS.modalSubmit,
  title: "色選択 smoke",
  components: [
    labelComponent({
      label: "アクセントカラー",
      component: colorPickerComponent({
        customId: IDS.colorField,
        required: false,
      }),
    }),
  ],
};

async function main(): Promise<void> {
  const token = process.env.DISCORD_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  const channelId = process.env[CHANNEL_ENV];
  if (!token || !guildId || !channelId) {
    throw new Error(`components smoke requires DISCORD_TOKEN, DISCORD_GUILD_ID and ${CHANNEL_ENV}`);
  }

  const passed = new Set<string>();
  const record = (name: string): void => {
    if (passed.has(name)) return;
    passed.add(name);
    console.log(`PASS ${name} (${passed.size}/4)`);
    if (passed.size === 4) {
      console.log("components smoke: all checks passed");
      process.exit(0);
    }
  };
  const timer = setTimeout(() => {
    console.error(`components smoke timed out; passed: ${[...passed].join(", ") || "none"}`);
    process.exit(1);
  }, TIMEOUT_MS);
  timer.unref();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
  });

  menuActionItemDispatcher(client).register(IDS.menuPrefix, async (interaction) => {
    await interaction.reply({
      content: `menu action received: ${interaction.customId}`,
      flags: MessageFlags.Ephemeral,
    });
    record("menu-action");
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isButton() && interaction.customId === IDS.pageButton) {
        await interaction.update({ components: smokePage("## V2 smoke — page 2 (edited)") });
        record("edit");
        return;
      }
      if (interaction.isButton() && interaction.customId === IDS.colorButton) {
        // discord.js has no ColorPicker modal builder; the payload is plain
        // API JSON, same contract the announce feature uses.
        await (
          interaction as unknown as { showModal: (modal: unknown) => Promise<unknown> }
        ).showModal(colorModal);
        return;
      }
      if (interaction.isModalSubmit() && interaction.customId === IDS.modalSubmit) {
        const color = getColorPickerValue(
          interaction.fields as Parameters<typeof getColorPickerValue>[0],
          IDS.colorField,
        );
        await interaction.reply({
          content: `color picker value: ${color === null ? "unset" : `0x${color.toString(16).padStart(6, "0")}`}`,
          flags: MessageFlags.Ephemeral,
        });
        record("modal");
      }
    } catch (error) {
      console.error("interaction handler failed:", error);
    }
  });

  client.once(Events.ClientReady, async (ready) => {
    console.log(`components smoke ready as ${ready.user.tag}`);
    const guild = await ready.guilds.fetch(guildId);
    const channel = await guild.channels.fetch(channelId);
    if (!channel?.isTextBased() || channel.isDMBased?.()) {
      throw new Error(`${CHANNEL_ENV} must be a guild text channel`);
    }
    const flags = COMPONENTS_V2_FLAG;
    await channel.send({
      components: smokePage("## V2 smoke — page 1"),
      flags,
      allowedMentions: { parse: [] },
    } as never);
    console.log("PASS send (1/4) — smoke message posted; click the buttons/menu now");
    passed.add("send");
  });

  await client.login(token);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
