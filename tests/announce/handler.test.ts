import { ComponentType, PermissionFlagsBits } from "discord-api-types/v10";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnnounceCard } from "../../src/features/announce/card.js";
import { announceCommand } from "../../src/features/announce/command.js";
import { createAnnounceDraftStore } from "../../src/features/announce/drafts.js";
import { createAnnounceHandler } from "../../src/features/announce/handler.js";
import {
  ANNOUNCE_FIELD_BODY,
  ANNOUNCE_FIELD_COLOR,
  ANNOUNCE_FIELD_TITLE,
  ANNOUNCE_MODAL_ID,
  announceCancelId,
  announceConfirmId,
  announceEditId,
  buildAnnounceModal,
} from "../../src/features/announce/modal.js";
import type { AnnounceAccessCheck } from "../../src/features/announce/permissions.js";
import { collectComponentText } from "../lib/component-text.js";

const V2_FLAGS = 32768 | 64; // IsComponentsV2 | Ephemeral

type Captured = { content?: string; components?: unknown[]; flags?: number; ephemeral?: boolean };

function permissions(all: boolean) {
  return { has: () => all };
}

function makeFields(values: { title?: string; body?: string; color?: number | null }) {
  const entries = new Map<string, { type: number; value?: unknown }>([
    [ANNOUNCE_FIELD_TITLE, { type: ComponentType.TextInput, value: values.title ?? "タイトル" }],
    [ANNOUNCE_FIELD_BODY, { type: ComponentType.TextInput, value: values.body ?? "本文です" }],
    [
      ANNOUNCE_FIELD_COLOR,
      {
        type: ComponentType.ColorPicker,
        value: values.color === undefined ? null : values.color,
      },
    ],
  ]);
  return { getField: (customId: string) => entries.get(customId) };
}

function makeChannel(sendImpl?: (options?: Record<string, unknown>) => Promise<unknown>) {
  return {
    send: vi.fn(sendImpl ?? (async () => ({ url: "https://discord.com/channels/g1/c1/42" }))),
    permissionsFor: () => ({
      has: (bit: number | bigint) => bit === PermissionFlagsBits.SendMessages,
    }),
  };
}

function makeInteraction(overrides: Record<string, unknown> = {}) {
  const replies: Captured[] = [];
  const updates: Captured[] = [];
  const followUps: Captured[] = [];
  const modals: unknown[] = [];
  const channel = makeChannel();
  const interaction = {
    isModalSubmit: () => false,
    isButton: () => false,
    isChatInputCommand: () => false,
    customId: "",
    guildId: "g1",
    channelId: "c1",
    user: { id: "u1" },
    memberPermissions: permissions(true),
    fields: undefined as unknown,
    reply: vi.fn(async (opts: Captured) => {
      replies.push(opts);
      return {};
    }),
    update: vi.fn(async (opts: Captured) => {
      updates.push(opts);
      return {};
    }),
    followUp: vi.fn(async (opts: Captured) => {
      followUps.push(opts);
      return {};
    }),
    showModal: vi.fn(async (modal: unknown) => {
      modals.push(modal);
      return {};
    }),
    client: {
      user: { id: "bot1" },
      channels: { fetch: vi.fn(async () => channel) },
    },
    __replies: replies,
    __updates: updates,
    __followUps: followUps,
    __modals: modals,
    __channel: channel,
    ...overrides,
  };
  return interaction;
}

function makeHandler(
  nowRef?: { value: number },
  extraDeps: { checkAccess?: AnnounceAccessCheck } = {},
) {
  let counter = 0;
  const drafts = createAnnounceDraftStore({
    now: () => nowRef?.value ?? 1_000_000,
    generateId: () => `draft-${++counter}`,
  });
  const handler = createAnnounceHandler({
    drafts,
    now: () => nowRef?.value ?? 1_000_000,
    checkAccess: extraDeps.checkAccess,
  });
  return { handler, drafts };
}

async function submitModal(
  handler: ReturnType<typeof createAnnounceHandler>,
  fields: Parameters<typeof makeFields>[0],
  overrides: Record<string, unknown> = {},
) {
  const interaction = makeInteraction({
    isModalSubmit: () => true,
    customId: ANNOUNCE_MODAL_ID,
    fields: makeFields(fields),
    ...overrides,
  });
  await handler.handleInteraction(interaction);
  return interaction;
}

function buttonIdsFromPreview(interaction: { __replies: Captured[] }): {
  confirm: string;
  edit: string;
  cancel: string;
} {
  const components = interaction.__replies[0]?.components ?? [];
  const row = components.find((c) => (c as { type?: number }).type === ComponentType.ActionRow) as {
    components: { custom_id: string }[];
  };
  const ids = row.components.map((c) => c.custom_id);
  return {
    confirm: ids.find((id) => id.startsWith("announce:confirm:")) ?? "",
    edit: ids.find((id) => id.startsWith("announce:edit:")) ?? "",
    cancel: ids.find((id) => id.startsWith("announce:cancel:")) ?? "",
  };
}

async function clickButton(
  handler: ReturnType<typeof createAnnounceHandler>,
  customId: string,
  overrides: Record<string, unknown> = {},
) {
  const interaction = makeInteraction({
    isButton: () => true,
    customId,
    ...overrides,
  });
  await handler.handleInteraction(interaction);
  return interaction;
}

describe("/announce command", () => {
  it("shows the modal for a guild member with ManageMessages", async () => {
    const interaction = {
      inGuild: () => true,
      guild: {},
      memberPermissions: permissions(true),
      reply: vi.fn(async () => ({})),
      showModal: vi.fn(async () => ({})),
    };
    await announceCommand.execute({
      interaction: interaction as never,
      commandName: "announce",
    });
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("rejects DM usage and missing ManageMessages", async () => {
    const dm = {
      inGuild: () => false,
      guild: null,
      memberPermissions: permissions(true),
      reply: vi.fn(async () => ({})),
      showModal: vi.fn(async () => ({})),
    };
    await announceCommand.execute({ interaction: dm as never, commandName: "announce" });
    expect(dm.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
    expect(dm.showModal).not.toHaveBeenCalled();

    const noPerms = {
      inGuild: () => true,
      guild: {},
      memberPermissions: permissions(false),
      reply: vi.fn(async () => ({})),
      showModal: vi.fn(async () => ({})),
    };
    await announceCommand.execute({
      interaction: noPerms as never,
      commandName: "announce",
    });
    expect(noPerms.showModal).not.toHaveBeenCalled();
    expect(noPerms.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
  });
});

describe("announce modal payload", () => {
  it("builds title/body/color-picker labels within API limits", () => {
    const modal = buildAnnounceModal() as {
      custom_id: string;
      components: { type: number; component?: { type: number; custom_id?: string } }[];
    };
    expect(modal.custom_id).toBe(ANNOUNCE_MODAL_ID);
    expect(modal.components).toHaveLength(3);
    expect(modal.components.every((c) => c.type === ComponentType.Label)).toBe(true);
    const ids = modal.components.map((c) => c.component?.custom_id);
    expect(ids).toEqual([ANNOUNCE_FIELD_TITLE, ANNOUNCE_FIELD_BODY, ANNOUNCE_FIELD_COLOR]);
    const picker = modal.components[2]?.component;
    expect(picker?.type).toBe(ComponentType.ColorPicker);
  });
});

describe("announce draft store", () => {
  it("expires drafts after the TTL and supersedes same-binding previews", () => {
    let now = 0;
    let counter = 0;
    const store = createAnnounceDraftStore({
      ttlMs: 1000,
      now: () => now,
      generateId: () => `d${++counter}`,
    });
    const first = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "t",
      body: "b",
      color: null,
    });
    now = 500;
    const second = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "t2",
      body: "b2",
      color: 0,
    });
    // The superseded draft's content is discarded immediately by create().
    expect(store.get(first.id)).toBeUndefined();
    now = 2000;
    expect(store.get(second.id)).toBeUndefined();
  });

  it("redacts content on terminal transitions and releases skeletons via sweep", () => {
    let counter = 0;
    const store = createAnnounceDraftStore({ generateId: () => `d${++counter}` });
    const draft = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "secret title",
      body: "secret body",
      color: 123,
    });
    store.mark(draft.id, "cancelled");
    const skeleton = store.get(draft.id);
    expect(skeleton?.state).toBe("cancelled");
    expect(skeleton?.title).toBe("");
    expect(skeleton?.body).toBe("");
    expect(skeleton?.color).toBeNull();
    expect(store.sweep()).toBe(1);
    expect(store.get(draft.id)).toBeUndefined();
  });

  it("claims a preview exactly once and refuses expired/already-claimed drafts", () => {
    let now = 0;
    let counter = 0;
    const store = createAnnounceDraftStore({
      ttlMs: 1000,
      now: () => now,
      generateId: () => `d${++counter}`,
    });
    const draft = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "t",
      body: "b",
      color: null,
    });
    expect(store.claim(draft.id)?.state).toBe("posting");
    // Second claim loses — this is what makes double-confirm impossible.
    expect(store.claim(draft.id)).toBeUndefined();
    // mark cannot bypass claim or resurrect terminal states.
    store.mark(draft.id, "posted");
    store.mark(draft.id, "preview");
    expect(store.get(draft.id)?.state).toBe("posted");

    now = 2000;
    const expired = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c2",
      title: "t",
      body: "b",
      color: null,
    });
    now = 3000;
    expect(store.claim(expired.id)).toBeUndefined();
    // The expired claim terminates the draft; the skeleton is released
    // by the next sweep.
    expect(store.get(expired.id)).toMatchObject({ state: "superseded" });
    store.sweep();
    expect(store.get(expired.id)).toBeUndefined();
  });

  it("releases posting content at TTL while keeping the skeleton for outcome tracking", () => {
    let now = 0;
    const store = createAnnounceDraftStore({ ttlMs: 1000, now: () => now });
    const draft = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "secret-title",
      body: "secret-body",
      color: 0x112233,
    });
    store.claim(draft.id);
    now = 2000; // TTL passes while the send is still in flight
    store.sweep();
    const skeleton = store.get(draft.id);
    // Content retention bound holds even mid-send: title/body/color are
    // gone, but the skeleton remains so the outcome can still land.
    expect(skeleton?.state).toBe("posting");
    expect(skeleton?.title).toBe("");
    expect(skeleton?.body).toBe("");
    expect(skeleton?.color).toBeNull();
    // The send resolving afterwards still records its terminal state.
    store.mark(draft.id, "posted");
    expect(store.get(draft.id)?.state).toBe("posted");
    store.sweep();
    expect(store.get(draft.id)).toBeUndefined();
  });
});

describe("announce draft TTL deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases preview content at the deadline via the event-loop timer, without a manual sweep", async () => {
    let now = 0;
    let counter = 0;
    const store = createAnnounceDraftStore({
      ttlMs: 1000,
      now: () => now,
      generateId: () => `d${++counter}`,
    });
    const draft = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "secret-title",
      body: "secret-body",
      color: 0x112233,
    });

    // One millisecond before the deadline the content is still retained.
    now = 999;
    await vi.advanceTimersByTimeAsync(999);
    expect(draft.state).toBe("preview");
    expect(draft.title).toBe("secret-title");

    // At the deadline the per-draft timer terminates the preview and
    // redacts content — no store.sweep() call is involved.
    now = 1000;
    await vi.advanceTimersByTimeAsync(1);
    expect(draft.state).toBe("superseded");
    expect(draft.title).toBe("");
    expect(draft.body).toBe("");
    expect(draft.color).toBeNull();
    expect(store.get(draft.id)).toBeUndefined();
  });

  it("releases posting content at the deadline while keeping the skeleton for the send outcome", async () => {
    let now = 0;
    let counter = 0;
    const store = createAnnounceDraftStore({
      ttlMs: 1000,
      now: () => now,
      generateId: () => `d${++counter}`,
    });
    const draft = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "secret-title",
      body: "secret-body",
      color: 0x112233,
    });
    const claimed = store.claim(draft.id);
    expect(claimed?.state).toBe("posting");

    now = 999;
    await vi.advanceTimersByTimeAsync(999);
    expect(draft.title).toBe("secret-title");

    // Deadline reached mid-send: content is released by the timer, but
    // the posting skeleton survives so the outcome can still land.
    now = 1000;
    await vi.advanceTimersByTimeAsync(1);
    expect(draft.state).toBe("posting");
    expect(draft.title).toBe("");
    expect(draft.body).toBe("");
    expect(draft.color).toBeNull();

    // An in-flight send resolving after the deadline still records its
    // terminal state — unknown stays terminal and never repostable.
    store.mark(draft.id, "unknown");
    const terminal = store.get(draft.id);
    expect(terminal?.state).toBe("unknown");
    expect(terminal?.title).toBe("");
    expect(store.claim(draft.id)).toBeUndefined();
  });

  it("never returns posting content past the deadline via get, even before the timer fires", () => {
    let now = 0;
    const store = createAnnounceDraftStore({ ttlMs: 1000, now: () => now });
    const draft = store.create({
      userId: "u",
      guildId: "g",
      channelId: "c",
      title: "secret-title",
      body: "secret-body",
      color: 0x112233,
    });
    store.claim(draft.id);

    // The injected clock passes the deadline while the real timer is
    // still pending: the lazy read path must redact, not return content.
    now = 1500;
    const read = store.get(draft.id);
    expect(read?.state).toBe("posting");
    expect(read?.title).toBe("");
    expect(read?.body).toBe("");
    expect(read?.color).toBeNull();
  });
});

describe("announce modal submit", () => {
  it("rejects blank title and body", async () => {
    const { handler } = makeHandler();
    const blankTitle = await submitModal(handler, { title: "   ", body: "ok" });
    expect(blankTitle.__replies[0]?.content).toContain("タイトル");
    const blankBody = await submitModal(handler, { title: "ok", body: "  " });
    expect(blankBody.__replies[0]?.content).toContain("本文");
  });

  it("rejects oversized input and non-guild submissions", async () => {
    const { handler } = makeHandler();
    const long = await submitModal(handler, { title: "x".repeat(101), body: "ok" });
    expect(long.__replies[0]?.content).toContain("100");
    const dm = await submitModal(handler, {}, { guildId: null });
    expect(dm.__replies[0]?.content).toContain("サーバー内");
  });

  it("rejects users without ManageMessages", async () => {
    const { handler } = makeHandler();
    const interaction = await submitModal(
      handler,
      {},
      {
        memberPermissions: permissions(false),
      },
    );
    expect(interaction.__replies[0]?.content).toContain("Manage Messages");
  });

  it("replies with an ephemeral V2 preview bound to a draft", async () => {
    const { handler } = makeHandler();
    const interaction = await submitModal(handler, {
      title: "メンテナンス",
      body: "明日 2:00-4:00",
      color: 0x57f287,
    });
    const reply = interaction.__replies[0];
    expect(reply?.flags).toBe(V2_FLAGS);
    const ids = buttonIdsFromPreview(interaction);
    expect(ids.confirm).toBe(announceConfirmId("draft-1"));
    expect(ids.edit).toBe(announceEditId("draft-1"));
    expect(ids.cancel).toBe(announceCancelId("draft-1"));
    const text = collectComponentText(reply?.components ?? []).join("\n");
    expect(text).toContain("メンテナンス");
    expect(text).toContain("明日 2:00-4:00");
    const container = (reply?.components ?? []).find(
      (c) => (c as { type?: number }).type === ComponentType.Container,
    ) as { accent_color?: number };
    expect(container.accent_color).toBe(0x57f287);
  });

  it("treats color 0 as black and unset as no accent_color", async () => {
    const { handler } = makeHandler();
    const black = await submitModal(handler, { color: 0 });
    const blackCard = (black.__replies[0]?.components ?? []).find(
      (c) => (c as { type?: number }).type === ComponentType.Container,
    ) as { accent_color?: number };
    expect(blackCard.accent_color).toBe(0);

    const unset = await submitModal(handler, { color: null });
    const unsetCard = (unset.__replies[0]?.components ?? []).find(
      (c) => (c as { type?: number }).type === ComponentType.Container,
    ) as { accent_color?: number };
    expect(unsetCard.accent_color).toBeUndefined();
  });
});

describe("announce confirm/cancel/edit", () => {
  async function previewed(setup?: { nowRef?: { value: number } }) {
    const { handler, drafts } = makeHandler(setup?.nowRef);
    const preview = await submitModal(handler, {});
    return { handler, drafts, preview, ids: buttonIdsFromPreview(preview) };
  }

  it("posts exactly one card matching the preview on confirm", async () => {
    const { handler, preview, ids } = await previewed();
    const channel = makeChannel();
    const confirm = await clickButton(handler, ids.confirm, {
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } },
    });
    expect(channel.send).toHaveBeenCalledTimes(1);
    const sendOptions = channel.send.mock.calls[0]?.[0] as {
      components: unknown[];
      flags: number;
      allowedMentions: { parse: string[] };
    };
    expect(sendOptions.flags).toBe(32768);
    expect(sendOptions.allowedMentions).toEqual({ parse: [] });
    // Posted card is identical to the previewed card.
    const previewCard = (preview.__replies[0]?.components ?? []).find(
      (c) => (c as { type?: number }).type === ComponentType.Container,
    );
    expect(sendOptions.components[0]).toEqual(previewCard);
    expect(confirm.__updates).toHaveLength(1);
    expect(confirm.__replies).toHaveLength(0);
  });

  it("blocks a second confirm after posting", async () => {
    const { handler, ids } = await previewed();
    const channel = makeChannel();
    const client = { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } };
    await clickButton(handler, ids.confirm, { client });
    const second = await clickButton(handler, ids.confirm, { client });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(second.__replies[0]?.content).toContain("無効");
  });

  it("cancel marks the draft and removes the buttons", async () => {
    const { handler, drafts, ids } = await previewed();
    const cancel = await clickButton(handler, ids.cancel);
    expect(drafts.get("draft-1")?.state).toBe("cancelled");
    const update = cancel.__updates[0];
    expect(update?.flags).toBe(V2_FLAGS);
    const text = collectComponentText(update?.components ?? []).join("\n");
    expect(text).toContain("キャンセル");
  });

  it("edit re-opens the modal prefilled; resubmitting supersedes the old draft", async () => {
    const { handler, ids } = await previewed();
    const edit = await clickButton(handler, ids.edit);
    expect(edit.__modals).toHaveLength(1);
    const modal = edit.__modals[0] as {
      components: { component?: { custom_id?: string; value?: string } }[];
    };
    const values = new Map(
      modal.components.map((c) => [c.component?.custom_id, c.component?.value]),
    );
    expect(values.get(ANNOUNCE_FIELD_TITLE)).toBe("タイトル");
    expect(values.get(ANNOUNCE_FIELD_BODY)).toBe("本文です");

    // Resubmitting the edit modal creates a new draft and kills the old
    // preview's buttons, so a stale confirm can never post mismatched
    // content.
    const second = await submitModal(handler, { title: "新タイトル", body: "新本文" });
    const secondIds = buttonIdsFromPreview(second);
    expect(secondIds.confirm).not.toBe(ids.confirm);
    const stale = await clickButton(handler, ids.confirm);
    expect(stale.__replies[0]?.content).toContain("無効");
    const channel = makeChannel();
    const confirm = await clickButton(handler, secondIds.confirm, {
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } },
    });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(confirm.__updates).toHaveLength(1);
  });

  it("rejects other users, wrong channels, and revoked permissions", async () => {
    const { handler, ids } = await previewed();
    const other = await clickButton(handler, ids.confirm, { user: { id: "u2" } });
    expect(other.__replies[0]?.content).toContain("作成者");
    const wrongChannel = await clickButton(handler, ids.confirm, { channelId: "c2" });
    expect(wrongChannel.__replies[0]?.content).toContain("別の場所");
    const noPerms = await clickButton(handler, ids.confirm, {
      memberPermissions: permissions(false),
    });
    expect(noPerms.__replies[0]?.content).toContain("Manage Messages");
  });

  it("rejects expired drafts", async () => {
    const nowRef = { value: 1_000_000 };
    const { handler, ids } = await previewed({ nowRef });
    nowRef.value += 16 * 60 * 1000;
    const stale = await clickButton(handler, ids.confirm);
    expect(stale.__replies[0]?.content).toContain("期限切れ");
  });

  it("terminates as unknown on send throw — never repostable, content released", async () => {
    const { handler, drafts, ids } = await previewed();
    const failing = makeChannel(async () => {
      throw new Error("missing permissions");
    });
    const confirm = await clickButton(handler, ids.confirm, {
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => failing) } },
    });
    // Outcome is unknown: Discord may have created the message, so the
    // preview is replaced by a terminal notice — no retry path remains.
    expect(confirm.__updates).toHaveLength(1);
    const notice = JSON.stringify(confirm.__updates[0]?.components ?? []);
    expect(notice).toContain("結果を確認できませんでした");
    expect(notice).toContain("再送できません");
    const draft = drafts.get("draft-1");
    expect(draft?.state).toBe("unknown");
    expect(draft?.title).toBe("");
    expect(draft?.body).toBe("");
    expect(draft?.color).toBeNull();

    // A second confirm on the same draft can never resend.
    const retry = await clickButton(handler, ids.confirm, {
      client: {
        user: { id: "bot1" },
        channels: { fetch: vi.fn(async () => makeChannel()) },
      },
    });
    expect(retry.__replies[0]?.content).toContain("無効");
    expect(failing.send).toHaveBeenCalledTimes(1);
  });

  it("rejects when the bot lacks channel send permission", async () => {
    const { handler, ids } = await previewed();
    const noBotPerms = {
      send: vi.fn(async () => ({})),
      permissionsFor: () => ({ has: () => false }),
    };
    const confirm = await clickButton(handler, ids.confirm, {
      client: {
        user: { id: "bot1" },
        channels: { fetch: vi.fn(async () => noBotPerms) },
      },
    });
    expect(noBotPerms.send).not.toHaveBeenCalled();
    expect(confirm.__replies[0]?.content).toContain("Bot");
  });
});

describe("announce lifecycle hardening", () => {
  async function previewed(setup?: { nowRef?: { value: number } }) {
    const { handler, drafts } = makeHandler(setup?.nowRef);
    const preview = await submitModal(handler, {});
    return { handler, drafts, preview, ids: buttonIdsFromPreview(preview) };
  }

  function deferredChannel() {
    let resolveSend: ((value: unknown) => void) | undefined;
    const channel = makeChannel(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );
    return {
      channel,
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } },
      finish: () => resolveSend?.({ url: "https://discord.com/channels/g1/c1/42" }),
    };
  }

  it("posts at most one card when two confirms race a deferred send", async () => {
    const { handler, drafts, ids } = await previewed();
    const { channel, client, finish } = deferredChannel();

    const first = handler.handleInteraction(
      makeInteraction({ isButton: () => true, customId: ids.confirm, client }),
    );
    const second = handler.handleInteraction(
      makeInteraction({ isButton: () => true, customId: ids.confirm, client }),
    );
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    finish();
    await Promise.all([first, second]);

    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(drafts.get("draft-1")?.state).toBe("posted");
  });

  it("rejects cancel and edit while a confirm send is in flight", async () => {
    const { handler, drafts, ids } = await previewed();
    const { channel, client, finish } = deferredChannel();

    const confirmPromise = handler.handleInteraction(
      makeInteraction({ isButton: () => true, customId: ids.confirm, client }),
    );
    // Wait until the confirm has claimed the draft and is inside send().
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    const cancel = await clickButton(handler, ids.cancel, { client });
    const edit = await clickButton(handler, ids.edit, { client });
    finish();
    await confirmPromise;

    expect(drafts.get("draft-1")?.state).toBe("posted");
    expect(cancel.__replies[0]?.content).toContain("無効");
    expect(edit.__replies[0]?.content).toContain("無効");
    expect(edit.__modals).toHaveLength(0);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft non-repostable when the send outcome is unknown", async () => {
    const { handler, drafts, ids } = await previewed();
    let attempts = 0;
    const flaky = makeChannel(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("gateway timeout");
      return { url: "https://discord.com/channels/g1/c1/42" };
    });
    const client = { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => flaky) } };

    const failed = await clickButton(handler, ids.confirm, { client });
    expect(failed.__updates).toHaveLength(1);
    const draft = drafts.get("draft-1");
    expect(draft?.state).toBe("unknown");
    // Terminal redaction: no title/body/color is retained past the
    // outcome, satisfying the 15-minute content bound immediately.
    expect(draft?.title).toBe("");
    expect(draft?.body).toBe("");
    expect(draft?.color).toBeNull();

    // Even though the flaky channel would now succeed, the same draft
    // must never produce a second public message.
    const retry = await clickButton(handler, ids.confirm, { client });
    expect(retry.__replies[0]?.content).toContain("無効");
    expect(flaky.send).toHaveBeenCalledTimes(1);
    expect(drafts.get("draft-1")?.state).toBe("unknown");
  });

  it("keeps the draft retryable when the channel cannot be resolved (proven unsent)", async () => {
    const { handler, drafts, ids } = await previewed();
    let fetches = 0;
    const client = {
      user: { id: "bot1" },
      channels: {
        fetch: vi.fn(async () => {
          fetches += 1;
          if (fetches === 1) throw new Error("unknown channel");
          return makeChannel();
        }),
      },
    };

    const failed = await clickButton(handler, ids.confirm, { client });
    expect(failed.__replies[0]?.content).toContain("チャンネル");
    // Nothing was sent, so the draft stays an actionable preview.
    expect(drafts.get("draft-1")?.state).toBe("preview");

    const retry = await clickButton(handler, ids.confirm, { client });
    expect(retry.__updates).toHaveLength(1);
    expect(drafts.get("draft-1")?.state).toBe("posted");
  });

  it("keeps the draft actionable and unposted when checkAccess denies", async () => {
    const checkAccess = vi.fn(async () => ({ ok: false as const, reason: "権限がありません" }));
    const { handler, drafts } = makeHandler(undefined, { checkAccess });
    const preview = await submitModal(handler, {});
    const ids = buttonIdsFromPreview(preview);
    const channel = makeChannel();
    const confirm = await clickButton(handler, ids.confirm, {
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } },
    });

    expect(checkAccess).toHaveBeenCalledWith({
      guildId: "g1",
      channelId: "c1",
      userId: "u1",
    });
    expect(confirm.__replies[0]?.content).toContain("権限がありません");
    expect(channel.send).not.toHaveBeenCalled();
    expect(drafts.get("draft-1")?.state).toBe("preview");
  });

  it("completes the post even when the draft expires mid-send", async () => {
    const nowRef = { value: 1_000_000 };
    const { handler, drafts } = makeHandler(nowRef);
    const preview = await submitModal(handler, {});
    const ids = buttonIdsFromPreview(preview);
    const { channel, client, finish } = deferredChannel();

    const confirmPromise = handler.handleInteraction(
      makeInteraction({ isButton: () => true, customId: ids.confirm, client }),
    );
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    nowRef.value += 20 * 60 * 1000; // TTL passes while Discord send is in flight
    finish();
    await confirmPromise;

    // `posting` is not TTL-expirable: the in-flight send resolves to a
    // terminal posted state instead of being silently dropped.
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(drafts.get("draft-1")?.state).toBe("posted");
  });

  it("releases draft content when TTL passes mid-send, still completing the post", async () => {
    const nowRef = { value: 1_000_000 };
    const { handler, drafts } = makeHandler(nowRef);
    const preview = await submitModal(handler, {});
    const ids = buttonIdsFromPreview(preview);
    const { channel, client, finish } = deferredChannel();

    const confirmPromise = handler.handleInteraction(
      makeInteraction({ isButton: () => true, customId: ids.confirm, client }),
    );
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    nowRef.value += 20 * 60 * 1000; // TTL passes while Discord send is in flight
    // The periodic sweep releases content even though the send is still
    // unresolved — the 15-minute retention bound is not suspended by
    // `posting`.
    drafts.sweep();
    const midFlight = drafts.get("draft-1");
    expect(midFlight?.state).toBe("posting");
    expect(midFlight?.title).toBe("");
    expect(midFlight?.body).toBe("");
    expect(midFlight?.color).toBeNull();
    finish();
    await confirmPromise;

    // The send payload was already built at claim time, so the public
    // post carries the full content; only the stored copy is released.
    const sendOptions = channel.send.mock.calls[0]?.[0] as {
      components?: { components?: { content?: string }[] }[];
    };
    expect(JSON.stringify(sendOptions.components)).toContain("タイトル");
    expect(drafts.get("draft-1")?.state).toBe("posted");
  });

  it("releases posted content immediately while keeping the skeleton", async () => {
    const { handler, drafts, ids } = await previewed();
    const channel = makeChannel();
    await clickButton(handler, ids.confirm, {
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } },
    });
    const skeleton = drafts.get("draft-1");
    expect(skeleton?.state).toBe("posted");
    expect(skeleton?.title).toBe("");
    expect(skeleton?.body).toBe("");
  });

  it("binds the edit modal to its draft revision", async () => {
    const { handler, ids } = await previewed();
    const edit = await clickButton(handler, ids.edit);
    const modal = edit.__modals[0] as { custom_id?: string };
    expect(modal.custom_id).toBe("announce:modal:edit:draft-1");

    // First bound submit creates draft-2 and supersedes draft-1.
    const second = await submitModal(
      handler,
      { title: "改訂", body: "改訂本文" },
      { customId: "announce:modal:edit:draft-1" },
    );
    const secondIds = buttonIdsFromPreview(second);
    expect(secondIds.confirm).toBe(announceConfirmId("draft-2"));

    // Re-submitting the same (now stale) edit modal must NOT create a
    // draft-3 or kill draft-2.
    const stale = await submitModal(
      handler,
      { title: "さらに改訂", body: "x" },
      { customId: "announce:modal:edit:draft-1" },
    );
    expect(stale.__replies[0]?.content).toContain("更新");
    expect(stale.__replies[0]?.components).toBeUndefined();
    const channel = makeChannel();
    const confirm = await clickButton(handler, secondIds.confirm, {
      client: { user: { id: "bot1" }, channels: { fetch: vi.fn(async () => channel) } },
    });
    expect(confirm.__updates).toHaveLength(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });
});

describe("announce card builder", () => {
  it("enforces title/body bounds and the display budget", () => {
    expect(() => buildAnnounceCard({ title: "", body: "b", color: null })).toThrow(RangeError);
    expect(() => buildAnnounceCard({ title: "t", body: "b".repeat(3801), color: null })).toThrow(
      RangeError,
    );
    const card = buildAnnounceCard({ title: "t", body: "b", color: 0xffffff });
    const container = card[0] as { accent_color?: number; components: unknown[] };
    expect(container.accent_color).toBe(0xffffff);
    expect(container.components).toHaveLength(2);
  });
});
