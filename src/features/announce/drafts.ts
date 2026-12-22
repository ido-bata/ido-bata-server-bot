import { randomUUID } from "node:crypto";

export const ANNOUNCE_DRAFT_TTL_MS = 15 * 60 * 1000;

/**
 * Draft lifecycle:
 *
 * ```text
 * preview ──claim──▶ posting ──send ok──▶ posted
 *    │                  │
 *    │                  └──send fails──▶ preview (retry allowed)
 *    ├──cancel──▶ cancelled
 *    ├──supersede──▶ superseded
 *    └──TTL──▶ superseded
 * ```
 *
 * `posting` is the in-flight public send: it is claimed atomically so a
 * second confirm can never start a duplicate post, and cancel/edit/expiry
 * all refuse to touch it until the send resolves. Terminal states
 * (`posted` / `cancelled` / `superseded`) redact the draft content
 * immediately; skeletons are fully removed by the TTL sweep.
 */
export type AnnounceDraftState =
  | "preview"
  | "posting"
  | "posted"
  | "cancelled"
  | "superseded"
  | "failed";

const TERMINAL_STATES: ReadonlySet<AnnounceDraftState> = new Set([
  "posted",
  "cancelled",
  "superseded",
  "failed",
]);

export function isTerminalDraftState(state: AnnounceDraftState): boolean {
  return TERMINAL_STATES.has(state);
}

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
  /**
   * Atomically transitions a still-actionable preview draft to `posting`.
   * Returns the claimed draft, or `undefined` when the draft is missing,
   * expired, already claimed, or already terminal — callers MUST treat
   * `undefined` as "someone else owns this draft now".
   */
  claim: (id: string) => AnnounceDraft | undefined;
  /** Releases content of terminal/expired drafts; returns removed count. */
  sweep: () => number;
};

/** How often expired/terminal skeletons are physically removed. */
const SWEEP_INTERVAL_CAP_MS = 60_000;

export function createAnnounceDraftStore(
  options: { ttlMs?: number; now?: () => number; generateId?: () => string } = {},
): AnnounceDraftStore {
  const ttlMs = options.ttlMs ?? ANNOUNCE_DRAFT_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const generateId = options.generateId ?? (() => randomUUID());
  const drafts = new Map<string, AnnounceDraft>();

  function redact(draft: AnnounceDraft): void {
    draft.title = "";
    draft.body = "";
    draft.color = null;
  }

  function terminate(draft: AnnounceDraft, state: AnnounceDraftState): void {
    draft.state = state;
    redact(draft);
  }

  function isExpiredPreview(draft: AnnounceDraft): boolean {
    return draft.state === "preview" && now() >= draft.expiresAt;
  }

  const store: AnnounceDraftStore = {
    create(input) {
      const createdAt = now();
      // Release every terminal/expired skeleton first, then drop the
      // same-binding previews this new draft supersedes — their content
      // is discarded immediately rather than lingering until the next
      // sweep tick.
      store.sweep();
      for (const [id, draft] of drafts) {
        if (
          draft.state === "preview" &&
          draft.userId === input.userId &&
          draft.guildId === input.guildId &&
          draft.channelId === input.channelId
        ) {
          drafts.delete(id);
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
      if (isExpiredPreview(draft)) {
        terminate(draft, "superseded");
        return undefined;
      }
      return draft;
    },
    mark(id, state) {
      const draft = drafts.get(id);
      if (!draft) return;
      if (state === "posting") {
        // `posting` is only reachable through `claim`, which performs the
        // atomic preview→posting transition. A bare mark must never skip
        // that check.
        return;
      }
      if (isTerminalDraftState(state)) {
        terminate(draft, state);
        return;
      }
      // The only legal non-terminal transition is the send-failure
      // revert posting→preview; every other state→state move is a no-op
      // so a terminal draft can never be resurrected.
      if (draft.state === "posting" && state === "preview") {
        draft.state = "preview";
      }
    },
    claim(id) {
      const draft = drafts.get(id);
      if (!draft || draft.state !== "preview" || now() >= draft.expiresAt) {
        if (draft && isExpiredPreview(draft)) {
          terminate(draft, "superseded");
        }
        return undefined;
      }
      draft.state = "posting";
      return draft;
    },
    sweep() {
      let removed = 0;
      for (const [id, draft] of drafts) {
        if (isExpiredPreview(draft) || isTerminalDraftState(draft.state)) {
          drafts.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
  };

  // Bound skeleton retention even when the store is never touched again:
  // terminal and expired drafts are deleted on a timer, not only lazily.
  const sweepTimer = setInterval(() => store.sweep(), Math.min(ttlMs, SWEEP_INTERVAL_CAP_MS));
  if (typeof sweepTimer.unref === "function") {
    sweepTimer.unref();
  }

  return store;
}

/** True while a draft can still be confirmed/cancelled/edited. */
export function isDraftActionable(draft: AnnounceDraft | undefined, now: number): boolean {
  return draft !== undefined && draft.state === "preview" && now < draft.expiresAt;
}
