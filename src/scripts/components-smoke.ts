import "dotenv/config";

import { randomBytes } from "node:crypto";

import { ButtonBuilder, ButtonStyle, Client, Events, GatewayIntentBits } from "discord.js";
import type { APIMessage, APIMessageTopLevelComponent } from "discord-api-types/v10";
import {
  ChannelType,
  ComponentType,
  MessageFlags,
  Routes,
  ThumbnailSize,
} from "discord-api-types/v10";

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
  /** Discord user id allowed to submit this run's color modal. */
  private modalSubmitterId: string | null = null;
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
    if (interaction.kind === "modalSubmit") {
      // A modal submit must be the EXACT modal this run opened, submitted
      // by the SAME user who clicked the color button, and bound to this
      // run's message — Discord includes `message` on modal submits that
      // originate from message components.
      if (interaction.customId !== this.modalSubmitId) return false;
      if (this.modalSubmitterId === null || interaction.userId !== this.modalSubmitterId) {
        return false;
      }
      return interaction.messageId === this.sentMessageId;
    }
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
    const detail = this.checkRawMessage(raw, "## V2 smoke — page 1");
    return this.record("send", detail.pass, detail.detail);
  }

  /** Verify the edited message now shows THIS run's page-2 header. */
  verifyEditedMessage(raw: APIMessage | null): SmokeCheckResult {
    const detail = this.checkRawMessage(raw, "## V2 smoke — page 2");
    return this.record("edit", detail.pass, detail.detail);
  }

  private checkRawMessage(
    raw: APIMessage | null,
    headerNeedle: string,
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
    if (!this.hasExplicitThumbnailSize(raw)) {
      return {
        pass: false,
        detail: "no thumbnail component with explicit size=Small (4) in message components",
      };
    }
    return { pass: true, detail: `message ${raw.id} verified for run ${this.runId}` };
  }

  /**
   * Structural readback: walk the component tree for a Thumbnail
   * (component_type 11) carrying `size: ThumbnailSize.Small`. A string
   * search could false-positive on unrelated payload text.
   */
  private hasExplicitThumbnailSize(raw: APIMessage): boolean {
    const stack: unknown[] = [...(raw.components ?? [])];
    while (stack.length > 0) {
      const node = stack.pop() as Record<string, unknown> | null;
      if (!node || typeof node !== "object") continue;
      if (node.type === ComponentType.Thumbnail && node.size === ThumbnailSize.Small) {
        return true;
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) stack.push(...value);
        else if (value && typeof value === "object") stack.push(value);
      }
    }
    return false;
  }

  /** The color button was accepted → a modal bound to this run may open. */
  markModalOpened(userId?: string): void {
    this.modalSubmitterId = userId ?? null;
  }

  /**
   * Evaluate a modal submit's color value. PASS requires the EXACT
   * pre-selected 24-bit value — a different non-null color is a distinct
   * FAIL (recorded, not passed), and an unset (null) submission is
   * recorded separately so the operator can reopen the modal.
   */
  evaluateColorSubmit(fields: ModalFieldsLike | undefined): SmokeCheckResult {
    if (this.modalSubmitterId === null) {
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
      this.modalSubmitterId = null;
      this.ignored.push("color picker submitted unset (null) — recorded, not passed");
      return { pass: false, detail: "color picker value was unset (null)" };
    }
    this.modalSubmitterId = null;
    if (value !== SMOKE_EXPECTED_COLOR) {
      return this.record(
        "modal",
        false,
        `color picker returned 0x${value.toString(16).padStart(6, "0")}, expected 0x${SMOKE_EXPECTED_COLOR.toString(16).padStart(6, "0")}`,
      );
    }
    return this.record(
      "modal",
      true,
      `color picker returned expected 0x${value.toString(16).padStart(6, "0")}`,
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
  /**
   * Single shared completion: the FIRST finish(code) caller's code wins,
   * and every later caller (success path, timeout, setup failure) awaits
   * the SAME promise — so process.exit can never overtake the cleanup
   * (message delete + client destroy) that is still in flight.
   */
  private completion: Promise<number> | null = null;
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

  /** True once finish() ran — later calls join the same completion. */
  get isFinished(): boolean {
    return this.completion !== null;
  }

  finish(code: number): Promise<number> {
    this.completion ??= this.runFinish(code);
    return this.completion;
  }

  private async runFinish(code: number): Promise<number> {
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
// Run controller — routes normalized interactions through the verifier and
// funnels EVERY completed check into the same finish decision, so the run
// terminates successfully regardless of the order the operator performs
// the four steps in.
// ---------------------------------------------------------------------------

export type SmokeButtonOps = {
  /** Apply the page-2 edit to this run's message; return the re-fetched raw message. */
  applyPageEdit: () => Promise<APIMessage | null>;
  /** Open this run's color modal. */
  openColorModal: () => Promise<void>;
};

export type SmokeReplyOps = {
  /** Ephemeral reply bound to the interaction being handled. */
  reply: (content: string) => Promise<void>;
};

/**
 * Interaction router for one smoke run. Every handler ends by consulting
 * `verifier.complete` through `kickFinish`, so send→modal→menu→edit (and
 * every other legal ordering) reaches the same finish(0) path — a check
 * that lands last can never leave the run hanging until the timeout.
 */
export class SmokeRunController {
  private finishing: Promise<number> | null = null;

  constructor(
    private readonly verifier: ComponentsSmokeVerifier,
    private readonly finish: (code: number) => Promise<number>,
    private readonly onFinished?: (code: number) => void,
  ) {}

  /** Resolves once finish() has run — for callers that need the exit code. */
  get completion(): Promise<number> | null {
    return this.finishing;
  }

  private kickFinish(): void {
    if (this.finishing !== null || !this.verifier.complete) return;
    this.finishing = this.finish(0);
    if (this.onFinished) {
      void this.finishing.then((code) => this.onFinished?.(code));
    }
  }

  /** The freshly posted message was verified — send check recorded. */
  noteSentVerified(raw: APIMessage | null): void {
    this.verifier.verifySentMessage(raw);
    this.kickFinish();
  }

  async handleButton(interaction: SmokeInteraction, ops: SmokeButtonOps): Promise<void> {
    if (!this.verifier.owns(interaction)) {
      this.verifier.noteIgnored(`button ignored (foreign run/message): ${interaction.customId}`);
      return;
    }
    if (interaction.customId === this.verifier.pageButtonId) {
      this.verifier.verifyEditedMessage(await ops.applyPageEdit());
    } else if (interaction.customId === this.verifier.colorButtonId) {
      this.verifier.markModalOpened(interaction.userId);
      await ops.openColorModal();
    }
    this.kickFinish();
  }

  async handleModalSubmit(interaction: SmokeInteraction, ops: SmokeReplyOps): Promise<void> {
    if (!this.verifier.owns(interaction)) {
      this.verifier.noteIgnored(`modal submit ignored (foreign run): ${interaction.customId}`);
      return;
    }
    const verdict = this.verifier.evaluateColorSubmit(interaction.fields);
    await ops.reply(verdict.pass ? verdict.detail : `color check failed: ${verdict.detail}`);
    this.kickFinish();
  }

  async handleMenuAction(interaction: SmokeInteraction, ops: SmokeReplyOps): Promise<void> {
    if (!this.verifier.owns(interaction)) {
      this.verifier.noteIgnored(
        `menu action from foreign run/message ignored: ${interaction.customId}`,
      );
      return;
    }
    this.verifier.verifyMenuAction(interaction);
    await ops.reply(`menu action received: ${interaction.customId}`);
    this.kickFinish();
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
  const controller = new SmokeRunController(verifier, finish, (code) => {
    void finish(code).then((resolved) => process.exit(resolved));
  });

  menuActionItemDispatcher(client).register(verifier.menuPrefix, async (interaction) => {
    const normalized: SmokeInteraction = {
      kind: "menuAction",
      customId: interaction.customId,
      messageId: interaction.message?.id,
      channelId: interaction.channelId,
      guildId: interaction.guildId,
      userId: interaction.userId,
    };
    await controller.handleMenuAction(normalized, {
      reply: async (content) => {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
      },
    });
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
        await controller.handleButton(normalized, {
          applyPageEdit: async () => {
            await interaction.update({
              components: buildEditedSmokeComponents(verifier),
            });
            return fetchRawMessage(client.rest as never, channelId, harness.messageId ?? "");
          },
          openColorModal: () =>
            (
              interaction as unknown as { showModal: (modal: unknown) => Promise<unknown> }
            ).showModal(buildSmokeColorModal(verifier)) as Promise<void>,
        });
        return;
      }
      if (interaction.isModalSubmit()) {
        const normalized: SmokeInteraction = {
          kind: "modalSubmit",
          customId: interaction.customId,
          messageId: interaction.message?.id,
          ...base,
          fields: interaction.fields as unknown as ModalFieldsLike,
        };
        await controller.handleModalSubmit(normalized, {
          reply: async (content) => {
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
          },
        });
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
      controller.noteSentVerified(raw);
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
