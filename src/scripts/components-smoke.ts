import "dotenv/config";

import { randomBytes } from "node:crypto";

import { ButtonBuilder, ButtonStyle, Client, Events, GatewayIntentBits } from "discord.js";
import type { APIMessage, APIMessageTopLevelComponent } from "discord-api-types/v10";
import { ChannelType, MessageFlags, Routes, ThumbnailSize } from "discord-api-types/v10";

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
import { getColorPickerValue, type ModalFieldsLike } from "../lib/components/modal-fields.js";

/**
 * Real-API verification harness for the Components V2 surface (release
 * 0.4.0 checklist, issue #155). Posts one V2 smoke message to
 * COMPONENTS_SMOKE_CHANNEL_ID in the test guild, then walks a human
 * through the interactions the mock/serializer tests cannot prove:
 *
 *   1. send    — V2 message with container/section(+explicit thumbnail
 *                size)/collapsible/overflow; verified by re-fetching the
 *                stored message and matching THIS run's id + markers
 *   2. edit    — "ページ 2" button updates the message in place; verified
 *                by re-fetching and matching THIS run's edited header
 *   3. modal   — "色を選ぶ" opens a modal bound to this run; submitting
 *                the Color Picker must return the expected non-null
 *                24-bit value (unset submissions are recorded, not passed)
 *   4. menu    — overflow Menu Action Item (component_type 26) received
 *                through the raw-packet dispatcher discord.js drops;
 *                only accepted when it belongs to THIS run's message
 *
 * Every custom_id carries a per-run identifier, and every interaction is
 * matched against this run's guild/channel/message ids — a stale smoke
 * message or an unrelated interaction can never produce a PASS.
 *
 * Run: `COMPONENTS_SMOKE_CHANNEL_ID=<channel> bun run smoke:components`
 * Exits 0 when all checks pass, 1 on failure/timeout, after deleting the
 * smoke message and closing the client.
 */

const CHANNEL_ENV = "COMPONENTS_SMOKE_CHANNEL_ID";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** Known non-null color pre-selected in the smoke modal. */
export const SMOKE_EXPECTED_COLOR = 0x2ecc71;

export type SmokeCheckName = "send" | "edit" | "modal" | "menu";

export type SmokeCheckResult = { pass: boolean; detail: string };

/**
 * Normalized interaction shape the verifier consumes — produced by the
 * discord.js adapter below and by fakes in contract tests.
 */
export type SmokeInteraction = {
  kind: "button" | "modalSubmit" | "menuAction";
  customId: string;
  messageId?: string;
  channelId?: string;
  guildId?: string;
  userId?: string;
  fields?: ModalFieldsLike;
};

export type SmokeVerifierOptions = {
  guildId: string;
  channelId: string;
  /** Per-run identifier embedded in every custom_id. */
  runId: string;
};

/**
 * Ownership + verdict logic for one smoke run. Pure with respect to
 * Discord: the caller feeds it normalized interactions and fetched
 * message payloads, and it decides what counts as PASS/FAIL/ignored.
 */
export class ComponentsSmokeVerifier {
  readonly runId: string;
  private readonly guildId: string;
  private readonly channelId: string;
  private sentMessageId: string | null = null;
  private modalOpened = false;
  private readonly results = new Map<SmokeCheckName, SmokeCheckResult>();
  private readonly ignored: string[] = [];

  constructor(options: SmokeVerifierOptions) {
    this.runId = options.runId;
    this.guildId = options.guildId;
    this.channelId = options.channelId;
  }

  private prefix(): string {
    return `smoke:${this.runId}:`;
  }

  get pageButtonId(): string {
    return `${this.prefix()}page`;
  }
  get colorButtonId(): string {
    return `${this.prefix()}color`;
  }
  get modalSubmitId(): string {
    return `${this.prefix()}color:submit`;
  }
  get colorFieldId(): string {
    return `${this.prefix()}color:value`;
  }
  get menuPrefix(): string {
    return `${this.prefix()}menu:`;
  }
  get menuItemId(): string {
    return `${this.prefix()}menu:ping`;
  }

  /** Record the message id this run posted; later checks require it. */
  markSent(messageId: string): void {
    this.sentMessageId = messageId;
  }

  get messageId(): string | null {
    return this.sentMessageId;
  }

  /** True when the interaction provably belongs to THIS run. */
  owns(interaction: SmokeInteraction): boolean {
    if (!interaction.customId.startsWith(this.prefix())) return false;
    if (interaction.guildId !== this.guildId || interaction.channelId !== this.channelId) {
      return false;
    }
    if (this.sentMessageId === null) return false;
    // Modal submits carry no message reference; the run-bound modal
    // custom_id plus channel/guild is the ownership proof there.
    if (interaction.kind === "modalSubmit") return true;
    return interaction.messageId === this.sentMessageId;
  }

  /** Record an interaction rejected by ownership as evidence, not a pass. */
  noteIgnored(reason: string): void {
    this.ignored.push(reason);
  }

  /**
   * Verify the freshly fetched raw message proves THIS run's V2 send:
   * the message id matches, the V2 flag is set, the serialized components
   * contain this run's marker and an explicit thumbnail size.
   */
  verifySentMessage(raw: APIMessage | null): SmokeCheckResult {
    const detail = this.checkRawMessage(raw, "## V2 smoke — page 1", '"size":4');
    return this.record("send", detail.pass, detail.detail);
  }

  /** Verify the edited message now shows THIS run's page-2 header. */
  verifyEditedMessage(raw: APIMessage | null): SmokeCheckResult {
    const detail = this.checkRawMessage(raw, "## V2 smoke — page 2", '"size":4');
    return this.record("edit", detail.pass, detail.detail);
  }

  private checkRawMessage(
    raw: APIMessage | null,
    headerNeedle: string,
    extraNeedle: string,
  ): { pass: boolean; detail: string } {
    if (!raw) return { pass: false, detail: "message fetch returned nothing" };
    if (this.sentMessageId !== null && raw.id !== this.sentMessageId) {
      return {
        pass: false,
        detail: `fetched message id ${raw.id} is not this run's ${this.sentMessageId}`,
      };
    }
    const flags = typeof raw.flags === "number" ? raw.flags : 0;
    if ((flags & COMPONENTS_V2_FLAG) === 0) {
      return { pass: false, detail: "message lacks the Components V2 flag" };
    }
    const serialized = JSON.stringify(raw.components ?? raw);
    if (!serialized.includes(this.runId)) {
      return { pass: false, detail: "message components do not contain this run's marker" };
    }
    if (!serialized.includes(headerNeedle)) {
      return { pass: false, detail: `edited header "${headerNeedle}" not found` };
    }
    if (!serialized.includes(extraNeedle)) {
      return { pass: false, detail: `explicit thumbnail size marker ${extraNeedle} not found` };
    }
    return { pass: true, detail: `message ${raw.id} verified for run ${this.runId}` };
  }

  /** The color button was accepted → a modal bound to this run may open. */
  markModalOpened(): void {
    this.modalOpened = true;
  }

  /**
   * Evaluate a modal submit's color value. Non-null values pass (the
   * detail records whether it matched the pre-selected default); a null
   * (unset) submission is recorded distinctly and does NOT pass — the
   * operator can reopen the modal via the color button.
   */
  evaluateColorSubmit(fields: ModalFieldsLike | undefined): SmokeCheckResult {
    if (!this.modalOpened) {
      return this.record("modal", false, "modal submit arrived without an open modal this run");
    }
    if (!fields) {
      return this.record("modal", false, "modal submit carried no fields");
    }
    let value: number | null;
    try {
      value = getColorPickerValue(fields, this.colorFieldId);
    } catch (error) {
      return this.record(
        "modal",
        false,
        `color field unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (value === null) {
      this.modalOpened = false;
      this.ignored.push("color picker submitted unset (null) — recorded, not passed");
      return { pass: false, detail: "color picker value was unset (null)" };
    }
    this.modalOpened = false;
    const matched = value === SMOKE_EXPECTED_COLOR;
    return this.record(
      "modal",
      true,
      `color picker returned 0x${value.toString(16).padStart(6, "0")}` +
        (matched ? " (expected default)" : " (custom value)"),
    );
  }

  /** A menu action item belonging to this run was received. */
  verifyMenuAction(interaction: SmokeInteraction): SmokeCheckResult {
    return this.record(
      "menu",
      true,
      `menu action ${interaction.customId} on message ${interaction.messageId} by ${interaction.userId ?? "unknown"}`,
    );
  }

  private record(name: SmokeCheckName, pass: boolean, detail: string): SmokeCheckResult {
    // First verdict wins: a later duplicate interaction must not flip a
    // recorded PASS into FAIL (or vice versa).
    if (!this.results.has(name)) {
      this.results.set(name, { pass, detail });
    }
    return this.results.get(name) as SmokeCheckResult;
  }

  /** All four checks passed. */
  get complete(): boolean {
    return (["send", "edit", "modal", "menu"] as const).every(
      (name) => this.results.get(name)?.pass === true,
    );
  }

  status(): { results: Record<string, SmokeCheckResult>; ignored: string[] } {
    return {
      results: Object.fromEntries(this.results),
      ignored: [...this.ignored],
    };
  }
}

/** Unique per-run marker; collisions across runs are not possible. */
export function createSmokeRunId(): string {
  return `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
}

export function buildSmokeComponents(
  verifier: ComponentsSmokeVerifier,
  header = "## V2 smoke — page 1",
): APIMessageTopLevelComponent[] {
  const ids = verifier;
  return [
    textDisplayComponent(`${header} (${ids.runId})`),
    containerComponent({
      accentColor: 0x3498db,
      components: [
        textDisplayComponent("container body — accent color applied"),
        sectionComponent({
          components: [textDisplayComponent("section body with thumbnail accessory")],
          accessory: thumbnailComponent({
            url: "https://cdn.discordapp.com/embed/avatars/0.png",
            description: "default avatar",
            size: ThumbnailSize.Small,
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
        .setCustomId(ids.pageButtonId)
        .setLabel("ページ 2 へ")
        .setStyle(ButtonStyle.Primary)
        .toJSON(),
      new ButtonBuilder()
        .setCustomId(ids.colorButtonId)
        .setLabel("色を選ぶ")
        .setStyle(ButtonStyle.Secondary)
        .toJSON(),
    ]),
    actionRowComponent([
      overflowMenuComponent([
        overflowMenuGroup({
          label: "smoke",
          items: [menuActionItem({ label: "ping", customId: ids.menuItemId })],
        }),
      ]),
    ]),
  ];
}

export function buildEditedSmokeComponents(
  verifier: ComponentsSmokeVerifier,
): APIMessageTopLevelComponent[] {
  return buildSmokeComponents(verifier, "## V2 smoke — page 2");
}

export function buildSmokeColorModal(verifier: ComponentsSmokeVerifier): {
  custom_id: string;
  title: string;
  components: unknown[];
} {
  return {
    custom_id: verifier.modalSubmitId,
    title: "色選択 smoke",
    components: [
      labelComponent({
        label: "アクセントカラー",
        component: colorPickerComponent({
          customId: verifier.colorFieldId,
          required: false,
          default: SMOKE_EXPECTED_COLOR,
        }),
      }),
    ],
  };
}

export type SmokeHarnessDeps = {
  verifier: ComponentsSmokeVerifier;
  /** Deletes the smoke message; may throw — failures are surfaced, not hidden. */
  deleteMessage: (messageId: string) => Promise<void>;
  destroyClient: () => void;
  log?: (line: string) => void;
  /** Exit hook — injectable so contract tests never kill the test runner. */
  exit?: (code: number) => void;
};

/**
 * Owns one run's terminal lifecycle: prints the verdict table exactly
 * once, deletes this run's smoke message (delete failures are reported
 * explicitly), destroys the client, and resolves the exit code. Both
 * the success path and the timeout path funnel through `finish`, so
 * cleanup can never be skipped by one exit route.
 */
export class SmokeHarness {
  private finished = false;
  private sentMessageId: string | null = null;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly deps: SmokeHarnessDeps,
    timeoutMs: number,
  ) {
    this.timer = setTimeout(() => {
      this.log("components smoke timed out");
      void this.finish(1).then((code) => (this.deps.exit ?? process.exit)(code));
    }, timeoutMs);
    this.timer.unref();
  }

  private log(line: string): void {
    (this.deps.log ?? console.log)(line);
  }

  markSent(messageId: string): void {
    this.sentMessageId = messageId;
    this.deps.verifier.markSent(messageId);
  }

  get verifier(): ComponentsSmokeVerifier {
    return this.deps.verifier;
  }

  get messageId(): string | null {
    return this.sentMessageId;
  }

  /** True once finish() ran — later calls are no-ops. */
  get isFinished(): boolean {
    return this.finished;
  }

  async finish(code: number): Promise<number> {
    if (this.finished) return code;
    this.finished = true;
    clearTimeout(this.timer);
    const { results, ignored } = this.deps.verifier.status();
    for (const [name, result] of Object.entries(results)) {
      this.log(`${result.pass ? "PASS" : "FAIL"} ${name}: ${result.detail}`);
    }
    for (const note of ignored) this.log(`NOTE ${note}`);
    if (this.sentMessageId) {
      try {
        await this.deps.deleteMessage(this.sentMessageId);
        this.log(`cleanup: deleted smoke message ${this.sentMessageId}`);
      } catch (error) {
        this.log(
          `cleanup: FAILED to delete smoke message ${this.sentMessageId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    this.deps.destroyClient();
    return code;
  }
}

// ---------------------------------------------------------------------------
// Discord wiring — thin adapter over the verifier above.
// ---------------------------------------------------------------------------

type RestGet = (route: string, options?: { auth?: boolean }) => Promise<unknown>;

async function fetchRawMessage(
  rest: { get: RestGet },
  channelId: string,
  messageId: string,
): Promise<APIMessage | null> {
  try {
    return (await rest.get(Routes.channelMessage(channelId, messageId), {
      auth: false,
    })) as APIMessage;
  } catch {
    return null;
  }
}

async function runSmoke(): Promise<number> {
  const token = process.env.DISCORD_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  const channelId = process.env[CHANNEL_ENV];
  if (!token || !guildId || !channelId) {
    throw new Error(`components smoke requires DISCORD_TOKEN, DISCORD_GUILD_ID and ${CHANNEL_ENV}`);
  }

  const verifier = new ComponentsSmokeVerifier({
    guildId,
    channelId,
    runId: createSmokeRunId(),
  });
  const timeoutMs = Number(process.env.COMPONENTS_SMOKE_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
  });
  const harness = new SmokeHarness(
    {
      verifier,
      deleteMessage: async (messageId) => {
        await client.rest.delete(Routes.channelMessage(channelId, messageId), {
          auth: false,
        });
      },
      destroyClient: () => client.destroy(),
    },
    timeoutMs,
  );
  const finish = (code: number): Promise<number> => harness.finish(code);

  menuActionItemDispatcher(client).register(verifier.menuPrefix, async (interaction) => {
    const normalized: SmokeInteraction = {
      kind: "menuAction",
      customId: interaction.customId,
      messageId: interaction.message?.id,
      channelId: interaction.channelId,
      guildId: interaction.guildId,
      userId: interaction.userId,
    };
    if (!verifier.owns(normalized)) {
      verifier.noteIgnored(`menu action from foreign run/message ignored: ${interaction.customId}`);
      return;
    }
    await interaction.reply({
      content: `menu action received: ${interaction.customId}`,
      flags: MessageFlags.Ephemeral,
    });
    verifier.verifyMenuAction(normalized);
    if (verifier.complete) {
      process.exit(await finish(0));
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      const base = {
        channelId: interaction.channelId ?? undefined,
        guildId: interaction.guildId ?? undefined,
        userId: interaction.user?.id,
      };
      if (interaction.isButton()) {
        const normalized: SmokeInteraction = {
          kind: "button",
          customId: interaction.customId,
          messageId: interaction.message?.id,
          ...base,
        };
        if (!verifier.owns(normalized)) {
          verifier.noteIgnored(`button ignored (foreign run/message): ${interaction.customId}`);
          return;
        }
        if (interaction.customId === verifier.pageButtonId) {
          await interaction.update({
            components: buildEditedSmokeComponents(verifier),
          });
          const raw = await fetchRawMessage(
            client.rest as never,
            channelId,
            harness.messageId ?? "",
          );
          verifier.verifyEditedMessage(raw);
        } else if (interaction.customId === verifier.colorButtonId) {
          verifier.markModalOpened();
          await (
            interaction as unknown as { showModal: (modal: unknown) => Promise<unknown> }
          ).showModal(buildSmokeColorModal(verifier));
        }
        return;
      }
      if (interaction.isModalSubmit()) {
        const normalized: SmokeInteraction = {
          kind: "modalSubmit",
          customId: interaction.customId,
          ...base,
        };
        if (!verifier.owns(normalized)) {
          verifier.noteIgnored(`modal submit ignored (foreign run): ${interaction.customId}`);
          return;
        }
        const verdict = verifier.evaluateColorSubmit(
          interaction.fields as unknown as ModalFieldsLike,
        );
        await interaction.reply({
          content: verdict.pass ? verdict.detail : `color check failed: ${verdict.detail}`,
          flags: MessageFlags.Ephemeral,
        });
        if (verifier.complete) {
          process.exit(await finish(0));
        }
      }
    } catch (error) {
      console.error("interaction handler failed:", error);
    }
  });

  client.once(Events.ClientReady, async (ready) => {
    try {
      console.log(`components smoke ready as ${ready.user.tag} (run ${verifier.runId})`);
      const guild = await ready.guilds.fetch(guildId);
      const channel = await guild.channels.fetch(channelId);
      if (!channel || channel.type !== ChannelType.GuildText) {
        throw new Error(`${CHANNEL_ENV} must be a guild text channel`);
      }
      const message = await channel.send({
        components: buildSmokeComponents(verifier),
        flags: COMPONENTS_V2_FLAG,
        allowedMentions: { parse: [] },
      } as never);
      harness.markSent(message.id);
      const raw = await fetchRawMessage(client!.rest as never, channelId, message.id);
      verifier.verifySentMessage(raw);
      console.log(
        `smoke message ${message.id} posted — click 「ページ 2 へ」「色を選ぶ」and the overflow 「ping」`,
      );
    } catch (error) {
      console.error("smoke setup failed:", error);
      process.exit(await finish(1));
    }
  });

  await client.login(token);
  // Stay alive until finish() exits the process; the client keeps the
  // event loop running via the gateway connection.
  return await new Promise<number>(() => {});
}

const isMain = process.argv[1]?.endsWith("components-smoke.ts") ?? false;
if (isMain) {
  runSmoke()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
