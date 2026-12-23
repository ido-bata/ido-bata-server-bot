import type { SpotifyTrack } from "./activity.js";

export type StoredNowPlaying = {
  userId: string;
  guildId: string;
  displayName: string;
  track: SpotifyTrack;
  embedMessageId: string | null;
  /**
   * True while the tracked Discord card is known (or suspected) to NOT
   * reflect `track`: the last edit failed with an unknown outcome, or no
   * card message could be placed at all. While set, presence updates keep
   * retrying the card write instead of taking the same-track fast path,
   * and stop/stale cleanup still targets `embedMessageId` so a surviving
   * old card is never orphaned.
   */
  cardPending: boolean;
  /**
   * True while a stop/stale/withdrawal decided the listener is no longer
   * playing but the Discord card delete has an UNKNOWN outcome — the
   * message may still exist, so `embedMessageId` must be retained and the
   * delete retried on later cleanup passes. Never set while the user is
   * actively tracked; a new presence update with a track clears it by
   * rewriting the same card in place.
   */
  stopping?: boolean;
  /**
   * True when the last card SEND had an unknown outcome and no message id
   * was obtained. Discord may have created a card the bot cannot track,
   * so automatic resend is suppressed to avoid posting a duplicate; the
   * flag clears only when the entry is removed (stop/stale) or a later
   * confirmed send/edit establishes a tracked reference.
   *
   * The flag SURVIVES stop/stale: `remove` keeps the entry as a
   * `stopping` tombstone instead of dropping the only record of a
   * possibly-existing card, and the next presence update or cleanup
   * pass reconciles through `locateEmbed` — adopt the found card's id,
   * prove absence and resend safely, or stay suppressed while the
   * outcome remains unknown.
   */
  sendUnknown?: boolean;
  /**
   * Timestamp (ms) of the first unknown-outcome send, set together with
   * `sendUnknown`. Bounds the reconciliation scan window: a card created
   * by that send cannot be older than this instant (minus clock skew),
   * so a bounded channel scan can prove absence instead of guessing.
   */
  unresolvedSendAt?: number;
  /**
   * Correlation token embedded in the card's components, generated per
   * card SEND attempt and stable across edits of that card. It is the
   * ONLY identity proof `locateEmbed` accepts: display names, track
   * titles, and the now-playing marker are all forgeable by other
   * listeners' cards in a shared channel, while this token is unique to
   * the send attempt and survives renames. Process-local only — it is
   * never persisted, matching the non-persistence contract.
   */
  cardToken?: string;
  lastUpdatedAt: number;
};

export class NowPlayingStore {
  private readonly entries = new Map<string, StoredNowPlaying>();
  private readonly staleAfterMs: number;

  constructor(staleAfterMs: number) {
    if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
      throw new Error("staleAfterMs must be a positive number");
    }
    this.staleAfterMs = staleAfterMs;
  }

  get staleThresholdMs(): number {
    return this.staleAfterMs;
  }

  size(): number {
    return this.entries.size;
  }

  set(entry: StoredNowPlaying): void {
    this.entries.set(entry.userId, entry);
  }

  get(userId: string): StoredNowPlaying | undefined {
    return this.entries.get(userId);
  }

  delete(userId: string): boolean {
    return this.entries.delete(userId);
  }

  values(): StoredNowPlaying[] {
    return Array.from(this.entries.values());
  }

  pruneStale(now: number): StoredNowPlaying[] {
    const stale: StoredNowPlaying[] = [];
    for (const [userId, entry] of this.entries) {
      if (now - entry.lastUpdatedAt > this.staleAfterMs) {
        this.entries.delete(userId);
        stale.push(entry);
      }
    }
    return stale;
  }

  clear(): void {
    this.entries.clear();
  }

  isStale(entry: StoredNowPlaying, now: number): boolean {
    return now - entry.lastUpdatedAt > this.staleAfterMs;
  }

  isSameTrack(entry: StoredNowPlaying, track: SpotifyTrack): boolean {
    return (
      entry.track.title === track.title &&
      entry.track.artist === track.artist &&
      entry.track.trackId === track.trackId &&
      entry.track.artworkUrl === track.artworkUrl
    );
  }
}
