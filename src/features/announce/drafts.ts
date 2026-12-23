import { randomUUID } from "node:crypto";

export const ANNOUNCE_DRAFT_TTL_MS = 15 * 60 * 1000;

/**
 * Draft lifecycle:
 *
 * ```text
 * preview ──claim──▶ posting ──send ok──▶ posted
 *    │                  │
 *    │                  └──send throws──▶ unknown (terminal, never repostable)
 *    ├──cancel──▶ cancelled
 * ├──supersede──▶ superseded
 *    └──TTL──▶ superseded
 * ```
 *
 * `posting` is the in-flight public send: it is claimed atomically so a
 * second confirm can never start a duplicate post, and cancel/edit/expiry
 * all refuse to touch it until the send resolves. Discord has no send
 * idempotency, so a thrown send is outcome-UNKNOWN — the draft terminates
 * as `unknown` and is never returned to a re-postable preview; only
 * failures proven to happen before the send call (permissions, channel
 * resolution, card construction) leave the draft actionable.
 *
 * Terminal states (`posted` / `cancelled` / `superseded` / `unknown`)
 * redact the draft content immediately; skeletons are fully removed by
 * the TTL sweep. The 15-minute content-retention bound also applies to
 * in-flight sends: each draft carries a deadline timer that fires at
 * `expiresAt` and releases title/body/color — a `preview` terminates as
 * `superseded`, a `posting` keeps only its skeleton so the send outcome
 * can still be recorded. `get` applies the same release lazily so a
 * read can never observe content past the deadline even if the timer
 * has not fired yet.
 */
export type AnnounceDraftState =
  | "preview"
  | "posting"
  | "posted"
  | "cancelled"
  | "superseded"
  | "unknown";

const TERMINAL_STATES: ReadonlySet<AnnounceDraftState> = new Set([
  "posted",
  "cancelled",
  "superseded",
  "unknown",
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
  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function redact(draft: AnnounceDraft): void {
    draft.title = "";
    draft.body = "";
    draft.color = null;
  }

  function clearExpiry(id: string): void {
    const timer = expiryTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      expiryTimers.delete(id);
    }
  }

  function terminate(draft: AnnounceDraft, state: AnnounceDraftState): void {
    draft.state = state;
    redact(draft);
    clearExpiry(draft.id);
  }

  function isExpiredPreview(draft: AnnounceDraft): boolean {
    return draft.state === "preview" && now() >= draft.expiresAt;
  }

  function scheduleExpiry(draft: AnnounceDraft): void {
    clearExpiry(draft.id);
    const timer = setTimeout(
      () => {
        expiryTimers.delete(draft.id);
        expireDraft(draft);
      },
      Math.max(0, draft.expiresAt - now()),
    );
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    expiryTimers.set(draft.id, timer);
  }

  function expireDraft(draft: AnnounceDraft): void {
    if (isTerminalDraftState(draft.state)) return;
    // The timer may fire before the injected clock reaches the deadline;
    // re-arm for the remaining time instead of releasing early.
    if (now() < draft.expiresAt) {
      scheduleExpiry(draft);
      return;
    }
    if (draft.state === "posting") {
      // Deadline-accurate content release for an in-flight send: keep
      // the skeleton so the outcome can still be recorded, drop the
      // content now rather than at the next sweep tick.
      redact(draft);
      return;
    }
    terminate(draft, "superseded");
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
          clearExpiry(id);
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
      scheduleExpiry(draft);
      return draft;
    },
    get(id) {
      const draft = drafts.get(id);
      if (!draft) return undefined;
      if (draft.state === "posting" && now() >= draft.expiresAt) {
        // Lazy deadline release: a read must never observe posting
        // content past expiresAt, even if the deadline timer has not
        // fired yet. The skeleton stays for outcome tracking.
        redact(draft);
      }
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
      // Non-terminal marks are no-ops: `preview` exists only at create
      // and `posting` only via `claim`. A send outcome is never a
      // retryable preview — unknown results terminate as `unknown`.
    },
    claim(id) {
      const draft = drafts.get(id);
      if (draft?.state !== "preview" || now() >= draft.expiresAt) {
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
        if (draft.state === "posting" && now() >= draft.expiresAt) {
          // TTL bounds content retention even for in-flight sends:
          // release title/body/color now. The skeleton stays until the
          // send resolves so its outcome (posted/unknown) is still
          // recorded; a permanently hung send leaves only this empty
          // skeleton, never the content.
          redact(draft);
          continue;
        }
        if (isExpiredPreview(draft)) {
          // Terminate before dropping so the skeleton is redacted and
          // its deadline timer is released through the same path as
          // every other terminal transition.
          terminate(draft, "superseded");
        }
        if (isTerminalDraftState(draft.state)) {
          clearExpiry(id);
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
