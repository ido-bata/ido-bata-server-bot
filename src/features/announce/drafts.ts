import { randomUUID } from "node:crypto";

export const ANNOUNCE_DRAFT_TTL_MS = 15 * 60 * 1000;

export type AnnounceDraftState = "preview" | "posted" | "cancelled" | "superseded";

export type AnnounceDraft = {
  id: string;
  userId: string;
  guildId: string;
  channelId: string;
  title: string;
  body: string;
  /** 24-bit RGB integer, or `null` when the picker was left unset. */
  color: number | null;
  createdAt: number;
  expiresAt: number;
  state: AnnounceDraftState;
};

export type AnnounceDraftBinding = Pick<AnnounceDraft, "userId" | "guildId" | "channelId">;

export type AnnounceDraftStore = {
  /**
   * Stores a new preview draft and supersedes every still-open draft
   * bound to the same user+guild+channel, so a re-submitted edit modal
   * invalidates the previous preview's buttons.
   */
  create: (
    input: AnnounceDraftBinding & { title: string; body: string; color: number | null },
  ) => AnnounceDraft;
  get: (id: string) => AnnounceDraft | undefined;
  mark: (id: string, state: AnnounceDraftState) => void;
};

export function createAnnounceDraftStore(
  options: { ttlMs?: number; now?: () => number; generateId?: () => string } = {},
): AnnounceDraftStore {
  const ttlMs = options.ttlMs ?? ANNOUNCE_DRAFT_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const generateId = options.generateId ?? (() => randomUUID());
  const drafts = new Map<string, AnnounceDraft>();

  return {
    create(input) {
      const createdAt = now();
      for (const draft of drafts.values()) {
        if (
          draft.state === "preview" &&
          draft.userId === input.userId &&
          draft.guildId === input.guildId &&
          draft.channelId === input.channelId
        ) {
          draft.state = "superseded";
        }
      }
      const draft: AnnounceDraft = {
        id: generateId(),
        userId: input.userId,
        guildId: input.guildId,
        channelId: input.channelId,
        title: input.title,
        body: input.body,
        color: input.color,
        createdAt,
        expiresAt: createdAt + ttlMs,
        state: "preview",
      };
      drafts.set(draft.id, draft);
      return draft;
    },
    get(id) {
      const draft = drafts.get(id);
      if (!draft) return undefined;
      if (draft.state === "preview" && now() >= draft.expiresAt) {
        draft.state = "superseded";
        return undefined;
      }
      return draft;
    },
    mark(id, state) {
      const draft = drafts.get(id);
      if (draft) draft.state = state;
    },
  };
}

/** True while a draft can still be confirmed/cancelled/edited. */
export function isDraftActionable(draft: AnnounceDraft | undefined, now: number): boolean {
  return draft !== undefined && draft.state === "preview" && now < draft.expiresAt;
}
