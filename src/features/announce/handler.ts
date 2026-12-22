import { ButtonBuilder, ButtonStyle, PermissionFlagsBits } from "discord.js";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { MessageFlags } from "discord-api-types/v10";

import { actionRowComponent, textDisplayComponent } from "../../lib/components/builders.js";
import { COMPONENTS_V2_FLAG } from "../../lib/components/constants.js";
import { getColorPickerValue, type ModalFieldsLike } from "../../lib/components/modal-fields.js";
import { replyV2Pages } from "../../lib/components/reply.js";
import { ANNOUNCE_BODY_MAX, ANNOUNCE_TITLE_MAX, buildAnnounceCard } from "./card.js";
import {
  type AnnounceDraft,
  type AnnounceDraftStore,
  createAnnounceDraftStore,
  isDraftActionable,
} from "./drafts.js";
import {
  ANNOUNCE_BUTTON_PREFIX,
  ANNOUNCE_FIELD_BODY,
  ANNOUNCE_FIELD_COLOR,
  ANNOUNCE_FIELD_TITLE,
  ANNOUNCE_MODAL_EDIT_PREFIX,
  ANNOUNCE_MODAL_ID,
  announceCancelId,
  announceConfirmId,
  announceEditId,
  buildAnnounceModal,
  parseAnnounceEditModalId,
} from "./modal.js";
import type { AnnounceAccessCheck } from "./permissions.js";

type PermissionLike = { has: (permission: number | bigint) => boolean } | null | undefined;

type ReplyOptions = {
  content?: string;
  components?: readonly unknown[];
  ephemeral?: boolean;
  flags?: number;
};

type AnnounceInteraction = {
  isModalSubmit?: () => boolean;
  isButton?: () => boolean;
  isChatInputCommand?: () => boolean;
  customId: string;
  guildId: string | null;
  channelId: string;
  user: { id: string };
  memberPermissions?: PermissionLike;
  fields?: ModalFieldsLike;
  reply: (options: ReplyOptions) => Promise<unknown>;
  update: (options: ReplyOptions) => Promise<unknown>;
  followUp: (options: ReplyOptions) => Promise<unknown>;
  showModal: (modal: unknown) => Promise<unknown>;
  client: {
    user?: { id: string } | null;
    channels: { fetch: (channelId: string) => Promise<unknown> };
  };
};

type ChannelLike = {
  send: (options: Record<string, unknown>) => Promise<{ url?: string } | unknown>;
  permissionsFor?: (userId: string) => PermissionLike;
};

export type AnnounceHandlerDeps = {
  drafts?: AnnounceDraftStore;
  now?: () => number;
  /**
   * Fresh effective-permission check (executor posting rights +
   * ManageMessages + bot posting rights) run at post-confirm time.
   * Production wiring always provides it; tests may omit it.
   */
  checkAccess?: AnnounceAccessCheck;
};

type ResolvedDeps = Required<Pick<AnnounceHandlerDeps, "drafts" | "now">> &
  Pick<AnnounceHandlerDeps, "checkAccess">;

const V2_EPHEMERAL_FLAGS = COMPONENTS_V2_FLAG | MessageFlags.Ephemeral;

function hasManageMessages(interaction: AnnounceInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages) === true;
}

function isGuildInteraction(interaction: AnnounceInteraction): boolean {
  return interaction.guildId !== null && interaction.guildId !== undefined;
}

function parseButtonCustomId(customId: string): { action: string; draftId: string } | null {
  if (!customId.startsWith(ANNOUNCE_BUTTON_PREFIX)) return null;
  const rest = customId.slice(ANNOUNCE_BUTTON_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  return { action: rest.slice(0, separator), draftId: rest.slice(separator + 1) };
}

function previewComponents(draft: AnnounceDraft): APIMessageTopLevelComponent[] {
  const buttons = actionRowComponent([
    new ButtonBuilder()
      .setCustomId(announceConfirmId(draft.id))
      .setLabel("投稿する")
      .setStyle(ButtonStyle.Success)
      .toJSON(),
    new ButtonBuilder()
      .setCustomId(announceEditId(draft.id))
      .setLabel("編集")
      .setStyle(ButtonStyle.Secondary)
      .toJSON(),
    new ButtonBuilder()
      .setCustomId(announceCancelId(draft.id))
      .setLabel("キャンセル")
      .setStyle(ButtonStyle.Danger)
      .toJSON(),
  ]);
  return [
    textDisplayComponent("**告知プレビュー** — 内容を確認して「投稿する」を押してください。"),
    ...buildAnnounceCard(draft),
    buttons,
  ];
}

async function replyEphemeral(interaction: AnnounceInteraction, content: string): Promise<void> {
  await interaction.reply({ content, ephemeral: true });
}

async function handleModalSubmit(
  interaction: AnnounceInteraction,
  deps: ResolvedDeps,
): Promise<void> {
  const boundDraftId = parseAnnounceEditModalId(interaction.customId);
  const isModal =
    interaction.customId === ANNOUNCE_MODAL_ID ||
    (boundDraftId !== null && interaction.customId.startsWith(ANNOUNCE_MODAL_EDIT_PREFIX));
  if (!isModal) return;
  if (!isGuildInteraction(interaction)) {
    await replyEphemeral(interaction, "このコマンドはサーバー内でのみ使用できます。");
    return;
  }
  if (!hasManageMessages(interaction)) {
    await replyEphemeral(interaction, "告知の作成には Manage Messages 権限が必要です。");
    return;
  }
  if (!interaction.fields) {
    await replyEphemeral(interaction, "モーダルの内容を読み取れませんでした。");
    return;
  }

  const title = interaction.fields.getField(ANNOUNCE_FIELD_TITLE)?.value;
  const body = interaction.fields.getField(ANNOUNCE_FIELD_BODY)?.value;
  const trimmedTitle = typeof title === "string" ? title.trim() : "";
  const trimmedBody = typeof body === "string" ? body.trim() : "";
  if (trimmedTitle.length === 0) {
    await replyEphemeral(interaction, "タイトルを入力してください。");
    return;
  }
  if (trimmedTitle.length > ANNOUNCE_TITLE_MAX) {
    await replyEphemeral(
      interaction,
      `タイトルは ${ANNOUNCE_TITLE_MAX} 文字以内で入力してください。`,
    );
    return;
  }
  if (trimmedBody.length === 0) {
    await replyEphemeral(interaction, "本文を入力してください。");
    return;
  }
  if (trimmedBody.length > ANNOUNCE_BODY_MAX) {
    await replyEphemeral(interaction, `本文は ${ANNOUNCE_BODY_MAX} 文字以内で入力してください。`);
    return;
  }

  let color: number | null;
  try {
    color = getColorPickerValue(interaction.fields, ANNOUNCE_FIELD_COLOR);
  } catch {
    await replyEphemeral(interaction, "アクセントカラーの値が不正です。");
    return;
  }

  // An edit modal is bound to the exact draft revision it was opened
  // from. If that draft is gone, terminal, posting, expired, or bound to
  // a different place/user, the submit is stale: reject it WITHOUT
  // creating a draft, so it can never supersede a newer preview.
  if (boundDraftId !== null) {
    const bound = deps.drafts.get(boundDraftId);
    if (
      !bound ||
      !isDraftActionable(bound, deps.now()) ||
      bound.userId !== interaction.user.id ||
      bound.guildId !== interaction.guildId ||
      bound.channelId !== interaction.channelId
    ) {
      await replyEphemeral(interaction, "この編集対象のプレビューは既に更新されたか、無効です。");
      return;
    }
  }

  const draft = deps.drafts.create({
    userId: interaction.user.id,
    guildId: interaction.guildId as string,
    channelId: interaction.channelId,
    title: trimmedTitle,
    body: trimmedBody,
    color,
  });

  await replyV2Pages(interaction, [previewComponents(draft)], { ephemeral: true });
}

async function resolveActionableDraft(
  interaction: AnnounceInteraction,
  draftId: string,
  deps: Required<Pick<AnnounceHandlerDeps, "drafts" | "now">>,
): Promise<{ draft: AnnounceDraft } | { error: string }> {
  const draft = deps.drafts.get(draftId);
  if (!isDraftActionable(draft, deps.now())) {
    return { error: "この告知プレビューは無効か、期限切れです。" };
  }
  const actionable = draft as AnnounceDraft;
  if (actionable.userId !== interaction.user.id) {
    return { error: "このプレビューを操作できるのは作成者だけです。" };
  }
  if (
    actionable.guildId !== interaction.guildId ||
    actionable.channelId !== interaction.channelId
  ) {
    return { error: "このプレビューは別の場所で作成されました。" };
  }
  if (!hasManageMessages(interaction)) {
    return { error: "告知の操作には Manage Messages 権限が必要です。" };
  }
  return { draft: actionable };
}

async function fetchPostableChannel(
  interaction: AnnounceInteraction,
  channelId: string,
): Promise<{ channel: ChannelLike } | { error: string }> {
  let raw: unknown;
  try {
    raw = await interaction.client.channels.fetch(channelId);
  } catch {
    return { error: "投稿先チャンネルを取得できませんでした。" };
  }
  const channel = raw as ChannelLike | null;
  if (!channel || typeof channel.send !== "function") {
    return { error: "投稿先チャンネルに投稿できません。" };
  }
  const botId = interaction.client.user?.id;
  if (botId && typeof channel.permissionsFor === "function") {
    const permissions = channel.permissionsFor(botId);
    if (permissions && !permissions.has(PermissionFlagsBits.SendMessages)) {
      return { error: "Bot にこのチャンネルへの投稿権限がありません。" };
    }
  }
  return { channel };
}

async function handleButton(interaction: AnnounceInteraction, deps: ResolvedDeps): Promise<void> {
  const parsed = parseButtonCustomId(interaction.customId);
  if (!parsed) return;
  const { action, draftId } = parsed;

  const resolved = await resolveActionableDraft(interaction, draftId, deps);
  if ("error" in resolved) {
    await replyEphemeral(interaction, resolved.error);
    return;
  }
  const { draft } = resolved;

  if (action === "cancel") {
    deps.drafts.mark(draft.id, "cancelled");
    await interaction.update({
      components: [textDisplayComponent("告知の作成をキャンセルしました。")],
      flags: V2_EPHEMERAL_FLAGS,
    });
    return;
  }

  if (action === "edit") {
    await interaction.showModal(
      buildAnnounceModal({
        title: draft.title,
        body: draft.body,
        color: draft.color,
        draftId: draft.id,
      }),
    );
    return;
  }

  if (action !== "confirm") return;

  // Fresh permission resolution at confirm time: the preview may be old
  // enough that the executor's posting rights, ManageMessages, or the
  // bot's own send rights changed since the modal was submitted.
  if (deps.checkAccess) {
    const access = await deps.checkAccess({
      guildId: draft.guildId,
      channelId: draft.channelId,
      userId: interaction.user.id,
    });
    if (!access.ok) {
      await replyEphemeral(interaction, access.reason);
      return;
    }
  }

  const target = await fetchPostableChannel(interaction, draft.channelId);
  if ("error" in target) {
    await replyEphemeral(interaction, target.error);
    return;
  }

  // Card construction is local and cannot partially send: build it
  // BEFORE the claim so a construction failure is a proven-unsent error
  // and the draft stays retryable.
  let card: APIMessageTopLevelComponent[];
  try {
    card = buildAnnounceCard(draft);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await replyEphemeral(interaction, `告知カードを構築できませんでした: ${reason}`);
    return;
  }

  // Atomic preview→posting claim: a concurrent confirm, cancel, edit, or
  // TTL expiry can no longer interleave with the public send. Only one
  // claim can win, so at most one card is ever posted per draft.
  const claimed = deps.drafts.claim(draft.id);
  if (!claimed) {
    await replyEphemeral(interaction, "この告知プレビューは投稿処理中か、無効です。");
    return;
  }

  let posted: { url?: string } | unknown;
  try {
    posted = await target.channel.send({
      components: card,
      flags: COMPONENTS_V2_FLAG,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    // Discord has no send idempotency: a thrown send may still have
    // created the message, so the outcome is UNKNOWN. The draft
    // terminates and can never return to a re-postable preview — only
    // failures proven before the send call keep it actionable.
    deps.drafts.mark(draft.id, "unknown");
    const reason = error instanceof Error ? error.message : String(error);
    await interaction.update({
      components: [
        textDisplayComponent(
          `告知の投稿結果を確認できませんでした（メッセージが投稿された可能性があります）。重複防止のためこの下書きでは再送できません。チャンネルを確認し、必要な場合は新しく /announce を作成してください。（${reason}）`,
        ),
      ],
      flags: V2_EPHEMERAL_FLAGS,
    });
    return;
  }

  deps.drafts.mark(draft.id, "posted");
  const url =
    posted !== null && typeof posted === "object" && "url" in posted
      ? String((posted as { url?: unknown }).url ?? "")
      : "";
  await interaction.update({
    components: [
      textDisplayComponent(url.length > 0 ? `告知を投稿しました: ${url}` : "告知を投稿しました。"),
    ],
    flags: V2_EPHEMERAL_FLAGS,
  });
}

export function createAnnounceHandler(deps: AnnounceHandlerDeps = {}) {
  const resolvedDeps: ResolvedDeps = {
    drafts: deps.drafts ?? createAnnounceDraftStore(),
    now: deps.now ?? (() => Date.now()),
    checkAccess: deps.checkAccess,
  };

  return {
    handleInteraction: async (raw: unknown): Promise<void> => {
      const interaction = raw as AnnounceInteraction;
      if (!interaction || typeof interaction !== "object") return;
      if (interaction.isModalSubmit?.() === true) {
        await handleModalSubmit(interaction, resolvedDeps);
        return;
      }
      if (interaction.isButton?.() === true) {
        await handleButton(interaction, resolvedDeps);
        return;
      }
    },
  };
}

export function registerAnnounceHandlers(
  client: {
    on: (event: string, listener: (interaction: unknown) => Promise<unknown> | unknown) => unknown;
  },
  deps: AnnounceHandlerDeps = {},
): void {
  const handler = createAnnounceHandler(deps);
  client.on("interactionCreate", (interaction) => handler.handleInteraction(interaction));
}
