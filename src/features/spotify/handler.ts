import { randomUUID } from "node:crypto";

import type { SpotifyActivityShape, SpotifyTrack } from "./activity.js";
import { parseSpotifyActivity } from "./activity.js";
import {
  formatNowPlayingCard,
  type NowPlayingListener,
  type NowPlayingMessagePayload,
  type StopReason,
} from "./formatter.js";
import type { NowPlayingStore, StoredNowPlaying } from "./state.js";

export type PresenceUpdateInput = {
  userId: string;
  guildId: string | null;
  displayName: string;
  activities: ReadonlyArray<SpotifyActivityShape | null | undefined> | null | undefined;
};

/**
 * Tri-state outcome shared by card writes and deletes:
 * - `"ok"`: the operation is confirmed applied.
 * - `"missing"`: Discord confirmed the target message is gone (10008) —
 *   the only outcome that proves an old card cannot orphan.
 * - `"unknown"`: the outcome cannot be proven (transient API error, lost
 *   response, unreachable channel). The old card might still exist, so
 *   the caller must NOT assume it is gone and must keep retrying cleanup
 *   through the tracked reference instead of posting or dropping it.
 */
export type NowPlayingCardOutcome = "ok" | "missing" | "unknown";
export type NowPlayingCardDeleteResult = NowPlayingCardOutcome;

/**
 * Outcome of attempting to place a new card:
 * - `"sent"`: Discord confirmed the message and returned its id.
 * - `"unsent"`: proven nothing was sent (no reachable target) — safe to
 *   retry on the next presence update.
 * - `"unknown"`: the send was attempted but the outcome is unproven
 *   (thrown request, lost response). A card may exist that the bot
 *   cannot track, so resend is suppressed via `sendUnknown`.
 */
export type NowPlayingSendResult =
  | { kind: "sent"; messageId: string }
  | { kind: "unsent" }
  | { kind: "unknown" };

/**
 * Outcome of scanning the target channel for a possibly-untracked card
 * left by an unknown-outcome send:
 * - `"found"`: a matching bot-authored now-playing card exists; its id
 *   can be adopted so edit/delete reach it like any tracked card.
 * - `"absent"`: the bounded scan PROVED no such card exists (the window
 *   covers the whole period since the unknown send), so resending is
 *   safe — no orphan can be duplicated.
 * - `"unknown"`: the scan could not prove either way (channel
 *   unresolvable, fetch failed, window truncated, missing bound). The
 *   caller must stay suppressed rather than risk a duplicate card.
 */
export type NowPlayingLocateResult =
  | { kind: "found"; messageId: string }
  | { kind: "absent" }
  | { kind: "unknown" };

type SendEmbedFn = (
  userId: string,
  payload: NowPlayingMessagePayload,
  target: NowPlayingListener,
) => Promise<NowPlayingSendResult>;

type EditEmbedFn = (
  userId: string,
  messageId: string,
  payload: NowPlayingMessagePayload,
) => Promise<NowPlayingCardOutcome>;

type DeleteEmbedFn = (userId: string, messageId: string) => Promise<NowPlayingCardDeleteResult>;

/**
 * Reconciliation scan for an untracked card: `cardToken` is the
 * correlation token embedded in the card payload by the unresolved send
 * attempt — the ONLY acceptable identity proof, since display names and
 * track titles cannot distinguish this listener's card from another
 * listener's in a shared channel. `notBeforeMs` is the
 * `unresolvedSendAt` bound — the orphan cannot be older than that
 * instant, so the implementation may restrict the channel scan to
 * messages newer than it (minus clock skew) and treat an empty result
 * as proven absence.
 */
type LocateEmbedFn = (
  userId: string,
  cardToken: string,
  notBeforeMs: number | undefined,
) => Promise<NowPlayingLocateResult>;

/**
 * Generates the per-send-attempt correlation token embedded in V2 card
 * payloads. Injectable for deterministic tests; the default mixes the
 * listener id with a random UUID so tokens are unique per attempt and
 * still self-describing in logs.
 */
type CardTokenFn = (userId: string) => string;

const defaultCardToken: CardTokenFn = (userId) => `np1-${userId}-${randomUUID()}`;

export type NowPlayingHandlerDependencies = {
  store: NowPlayingStore;
  sendEmbed?: SendEmbedFn;
  editEmbed?: EditEmbedFn;
  deleteEmbed?: DeleteEmbedFn;
  locateEmbed?: LocateEmbedFn;
  cardToken?: CardTokenFn;
  now?: () => number;
};

export type NowPlayingHandlerResult =
  | { kind: "none" }
  | { kind: "started"; entry: StoredNowPlaying }
  | { kind: "updated"; entry: StoredNowPlaying }
  | {
      kind: "removed";
      entry: StoredNowPlaying;
      reason: StopReason;
      /**
       * True when the listener is no longer tracked but the card delete
       * outcome was unknown — `entry.embedMessageId` is retained in the
       * store with `stopping` set so later passes retry the delete.
       */
      cleanupPending: boolean;
    };

export type SpotifyNowPlayingHandler = {
  onPresenceUpdate: (input: PresenceUpdateInput) => Promise<NowPlayingHandlerResult>;
  pruneStale: () => Promise<NowPlayingHandlerResult[]>;
  stopFor: (userId: string, reason: StopReason) => Promise<NowPlayingHandlerResult | null>;
};

export function createSpotifyNowPlayingHandler(
  deps: NowPlayingHandlerDependencies,
): SpotifyNowPlayingHandler {
  const store = deps.store;
  const sendEmbed = deps.sendEmbed;
  const editEmbed = deps.editEmbed;
  const deleteEmbed = deps.deleteEmbed;
  const locateEmbed = deps.locateEmbed;
  const newCardToken = deps.cardToken ?? defaultCardToken;
  const now = deps.now ?? (() => Date.now());

  /**
   * Per-user serialization. `store.get → async Discord op → store.set`
   * is a TOCTOU window: two concurrent presence updates could both send
   * a card, and a stop landing mid-send could be overwritten by the
   * in-flight write. Every mutation for a user runs on that user's
   * promise chain, so presence updates, stopFor and prune cleanups are
   * totally ordered per listener. Different users proceed independently.
   */
  const chains = new Map<string, Promise<void>>();

  function enqueue<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = chains.get(userId) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(userId, settled);
    void settled.then(() => {
      if (chains.get(userId) === settled) {
        chains.delete(userId);
      }
    });
    return run;
  }

  function listenerFor(input: PresenceUpdateInput): NowPlayingListener {
    return { userId: input.userId, displayName: input.displayName };
  }

  /**
   * Reconcile an unresolved send (`sendUnknown` with no tracked id): a
   * previous send may have created a card Discord acknowledged but the
   * response never reached us. Locate it in the target channel by its
   * per-attempt `cardToken` — the only identity proof that cannot be
   * forged by another listener's card or broken by a rename —
   * `"found"` adopts the id so edit/delete reach it, `"absent"` proves
   * no orphan exists so resending is safe, `"unknown"` keeps resend
   * suppressed. A missing token, missing/failed locator, or thrown scan
   * always resolves to `"unknown"` — the safe side.
   */
  async function locateCard(entry: StoredNowPlaying): Promise<NowPlayingLocateResult> {
    if (!locateEmbed || !entry.cardToken) {
      return { kind: "unknown" };
    }
    return locateEmbed(entry.userId, entry.cardToken, entry.unresolvedSendAt).catch(
      (): NowPlayingLocateResult => ({ kind: "unknown" }),
    );
  }

  async function start(
    input: PresenceUpdateInput,
    track: SpotifyTrack,
    listener: NowPlayingListener,
  ): Promise<NowPlayingHandlerResult> {
    const existing = store.get(input.userId);
    const timestamp = now();

    if (
      existing &&
      store.isSameTrack(existing, track) &&
      !existing.cardPending &&
      !existing.stopping
    ) {
      const refreshed: StoredNowPlaying = {
        ...existing,
        displayName: input.displayName,
        lastUpdatedAt: timestamp,
      };
      store.set(refreshed);
      return { kind: "updated", entry: refreshed };
    }

    let embedMessageId: string | null = existing?.embedMessageId ?? null;
    let cardPending = false;
    // Only meaningful while no card reference exists: a confirmed send or
    // edit establishes `embedMessageId` and clears the suppression.
    let sendUnknown =
      existing !== undefined && existing.embedMessageId === null && existing.sendUnknown === true;

    // The card's correlation token: edits reuse the entry's token so the
    // tracked card keeps its identity; every new SEND attempt mints a
    // fresh token so two attempts can never share a reconciliation
    // trace. `dispatchedToken` records the token actually embedded in
    // the payload handed to Discord — it is stored only when a write
    // was attempted, so a suppressed pass never overwrites the token of
    // a still-unresolved send.
    let dispatchedToken: string | undefined;

    if (sendUnknown && existing?.stopping === true) {
      // Resume after stop/stale: the unresolved state survived as a
      // tombstone, so reconcile BEFORE any resend decision — this is
      // the only start path that scans, keeping continuously-active
      // suppressed entries from scanning on every presence update.
      // `found` adopts the orphan's id (it is then edited in place like
      // any tracked card — never duplicated); `absent` proves no orphan
      // exists inside the bounded window; `unknown` stays suppressed.
      const located = await locateCard(existing);
      if (located.kind === "found") {
        embedMessageId = located.messageId;
        sendUnknown = false;
      } else if (located.kind === "absent") {
        sendUnknown = false;
      }
    }

    if (embedMessageId) {
      if (editEmbed) {
        const editToken = existing?.cardToken ?? newCardToken(input.userId);
        dispatchedToken = editToken;
        const outcome = await editEmbed(
          input.userId,
          embedMessageId,
          formatNowPlayingCard(track, listener, editToken),
        ).catch((): NowPlayingCardOutcome => "unknown");
        if (outcome === "missing") {
          // Confirmed gone: the old card cannot orphan, so a replacement
          // is safe.
          embedMessageId = null;
          dispatchedToken = undefined;
        } else if (outcome === "unknown") {
          // The old card may still exist. Keep tracking its id — stop and
          // stale cleanup will still reach it — and retry the write on
          // the next presence update instead of posting a duplicate.
          cardPending = true;
        }
      } else {
        cardPending = true;
      }
    }
    if (!embedMessageId && !cardPending && !sendUnknown && sendEmbed) {
      const sendToken = newCardToken(input.userId);
      dispatchedToken = sendToken;
      const result = await sendEmbed(
        input.userId,
        formatNowPlayingCard(track, listener, sendToken),
        listener,
      ).catch((): NowPlayingSendResult => ({ kind: "unknown" }));
      if (result.kind === "sent") {
        embedMessageId = result.messageId;
      } else {
        // `unsent` is proven-safe to retry next update; `unknown` may
        // have created an untrackable card, so resend stays suppressed.
        cardPending = true;
        sendUnknown = result.kind === "unknown";
      }
    }
    cardPending = cardPending || embedMessageId === null;
    const unresolved = embedMessageId === null && sendUnknown;

    const entry: StoredNowPlaying = {
      userId: input.userId,
      guildId: input.guildId ?? existing?.guildId ?? "",
      displayName: input.displayName,
      track,
      embedMessageId,
      cardPending,
      sendUnknown: unresolved ? true : undefined,
      // Preserve the ORIGINAL unknown-send instant so the reconciliation
      // window keeps covering the orphan's creation time; a fresh unknown
      // send stamps now().
      unresolvedSendAt: unresolved
        ? existing?.sendUnknown === true
          ? (existing.unresolvedSendAt ?? timestamp)
          : timestamp
        : undefined,
      cardToken: dispatchedToken ?? existing?.cardToken,
      lastUpdatedAt: timestamp,
    };
    store.set(entry);

    return { kind: "started", entry };
  }

  /**
   * Remove the listener's tracking. The store reference is only dropped
   * once every possibly-existing card is CONFIRMED gone: a known id
   * needs `"ok"`/`"missing"` from delete, and an unresolved send
   * (`sendUnknown`, no id) must first be reconciled — a located orphan
   * is deleted through its adopted id, proven absence drops the entry,
   * and an inconclusive scan keeps a `stopping` tombstone so prune
   * passes and later presence updates keep retrying. The unresolved
   * state is never silently discarded while an orphan may exist.
   */
  async function remove(
    entry: StoredNowPlaying,
    reason: StopReason,
  ): Promise<NowPlayingHandlerResult> {
    let messageId = entry.embedMessageId;
    let locatedOrphan = false;

    if (messageId === null && entry.sendUnknown === true) {
      const located = await locateCard(entry);
      if (located.kind === "found") {
        // Adopt the orphan's id: it becomes an ordinary tracked
        // reference, deleted below like any known card.
        messageId = located.messageId;
        locatedOrphan = true;
      } else if (located.kind === "absent") {
        // The bounded scan proved no orphan exists — nothing to delete.
        store.delete(entry.userId);
        return { kind: "removed", entry, reason, cleanupPending: false };
      } else {
        // Still unproven: keep the tombstone so the unresolved state
        // survives this stop/stale and is retried on later passes.
        const pending: StoredNowPlaying = { ...entry, stopping: true };
        store.set(pending);
        return { kind: "removed", entry: pending, reason, cleanupPending: true };
      }
    }

    if (messageId !== null && (deleteEmbed || locatedOrphan)) {
      if (!deleteEmbed) {
        // A located orphan without a deleter wired: retain the adopted
        // reference rather than dropping the only handle on a card
        // known to exist.
        const pending: StoredNowPlaying = {
          ...entry,
          embedMessageId: messageId,
          stopping: true,
          sendUnknown: undefined,
          unresolvedSendAt: undefined,
        };
        store.set(pending);
        return { kind: "removed", entry: pending, reason, cleanupPending: true };
      }
      const outcome = await deleteEmbed(entry.userId, messageId).catch(
        (): NowPlayingCardDeleteResult => "unknown",
      );
      if (outcome === "unknown") {
        const pending: StoredNowPlaying = {
          ...entry,
          embedMessageId: messageId,
          stopping: true,
          // Once an id is tracked the send outcome is resolved — the
          // remaining question is only whether the delete lands.
          sendUnknown: locatedOrphan ? undefined : entry.sendUnknown,
          unresolvedSendAt: locatedOrphan ? undefined : entry.unresolvedSendAt,
        };
        store.set(pending);
        return { kind: "removed", entry: pending, reason, cleanupPending: true };
      }
    }
    store.delete(entry.userId);
    return { kind: "removed", entry, reason, cleanupPending: false };
  }

  async function applyPresence(input: PresenceUpdateInput): Promise<NowPlayingHandlerResult> {
    const track = parseSpotifyActivity(input.activities);

    if (!track) {
      const existing = store.get(input.userId);
      if (!existing) {
        return { kind: "none" };
      }
      const refreshed: StoredNowPlaying = {
        ...existing,
        displayName: input.displayName,
      };
      return remove(refreshed, "ended");
    }

    const listener = listenerFor(input);
    return start(input, track, listener);
  }

  async function pruneUser(userId: string): Promise<NowPlayingHandlerResult | null> {
    // Re-read inside the user's chain: an in-flight presence update may
    // have refreshed the entry after the candidate snapshot was taken.
    const entry = store.get(userId);
    if (!entry) {
      return null;
    }
    if (entry.stopping !== true && !store.isStale(entry, now())) {
      return null;
    }
    return remove(entry, "stale");
  }

  async function onPresenceUpdate(input: PresenceUpdateInput): Promise<NowPlayingHandlerResult> {
    return enqueue(input.userId, () => applyPresence(input));
  }

  async function pruneStale(): Promise<NowPlayingHandlerResult[]> {
    const timestamp = now();
    // Stopping entries are retried every pass regardless of age — their
    // card delete is still unconfirmed. Stale entries join the same
    // per-user serialized removal path.
    const candidates = store
      .values()
      .filter((entry) => entry.stopping === true || store.isStale(entry, timestamp))
      .map((entry) => entry.userId);
    const results = await Promise.all(
      candidates.map((userId) => enqueue(userId, () => pruneUser(userId))),
    );
    return results.filter((result): result is NowPlayingHandlerResult => result !== null);
  }

  async function stopFor(
    userId: string,
    reason: StopReason,
  ): Promise<NowPlayingHandlerResult | null> {
    return enqueue(userId, async () => {
      const existing = store.get(userId);
      if (!existing) {
        return null;
      }
      return remove(existing, reason);
    });
  }

  return { onPresenceUpdate, pruneStale, stopFor };
}
