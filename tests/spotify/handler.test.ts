import { ActivityType } from "discord.js";
import { describe, expect, it, vi } from "vitest";

import {
  createSpotifyNowPlayingHandler,
  type NowPlayingLocateResult,
  type NowPlayingSendResult,
  type PresenceUpdateInput,
} from "../../src/features/spotify/handler.js";
import { NowPlayingStore } from "../../src/features/spotify/state.js";
import { collectComponentText } from "../lib/component-text.js";

function spotifyActivity(
  overrides: Partial<{ title: string; artist: string; trackId: string }> = {},
) {
  return {
    type: ActivityType.Listening,
    name: "Spotify",
    details: overrides.title ?? "Never Gonna Give You Up",
    state: overrides.artist ?? "Rick Astley",
    syncId: overrides.trackId ?? "track-1",
    assets: null,
    timestamps: { start: 1_700_000_000_000, end: 1_700_000_180_000 },
  };
}

function presence(overrides: Partial<PresenceUpdateInput> = {}): PresenceUpdateInput {
  return {
    userId: "user-1",
    guildId: "guild-1",
    displayName: "alice",
    activities: [spotifyActivity()],
    ...overrides,
  };
}

describe("spotify now-playing handler", () => {
  it("starts a new entry and sends an embed when Spotify is detected", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn();
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    const result = await handler.onPresenceUpdate(presence());

    expect(result.kind).toBe("started");
    if (result.kind !== "started") return;
    expect(result.entry.userId).toBe("user-1");
    expect(result.entry.embedMessageId).toBe("msg-1");
    expect(result.entry.track.title).toBe("Never Gonna Give You Up");
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    expect(editEmbed).not.toHaveBeenCalled();
    expect(deleteEmbed).not.toHaveBeenCalled();
    expect(store.get("user-1")?.embedMessageId).toBe("msg-1");
    // The sent payload is the V2 card, not a legacy embed.
    const payload = (sendEmbed.mock.calls[0] as unknown[])?.[1] as Record<string, unknown>;
    expect(payload).toMatchObject({ flags: 32768, embeds: [] });
    expect(Array.isArray(payload.components)).toBe(true);
  });

  it("refreshes the entry timestamp when the same track is reported again", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn();
    const store = new NowPlayingStore(60_000);
    let currentTime = 1_000;
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
      now: () => currentTime,
    });

    await handler.onPresenceUpdate(presence());
    currentTime = 5_000;
    const result = await handler.onPresenceUpdate(presence());

    expect(result.kind).toBe("updated");
    expect(editEmbed).not.toHaveBeenCalled();
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    expect(store.get("user-1")?.lastUpdatedAt).toBe(5_000);
  });

  it("removes the entry and deletes the embed when Spotify stops", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const result = await handler.onPresenceUpdate(
      presence({ activities: [{ type: ActivityType.Playing, name: "VS Code" }] }),
    );

    expect(result.kind).toBe("removed");
    if (result.kind !== "removed") return;
    expect(result.reason).toBe("ended");
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "msg-1");
    expect(store.get("user-1")).toBeUndefined();
  });

  it("returns none when there is no Spotify activity and no prior entry", async () => {
    const sendEmbed = vi.fn();
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn();
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    const result = await handler.onPresenceUpdate(
      presence({ activities: [{ type: ActivityType.Watching, name: "YouTube" }] }),
    );

    expect(result.kind).toBe("none");
    expect(sendEmbed).not.toHaveBeenCalled();
    expect(deleteEmbed).not.toHaveBeenCalled();
  });

  it("does not crash when sendEmbed is missing and falls back to a null message id", async () => {
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store });
    const result = await handler.onPresenceUpdate(presence());
    expect(result.kind).toBe("started");
    if (result.kind !== "started") return;
    expect(result.entry.embedMessageId).toBeNull();
  });

  it("edits the existing message in place when the track changes", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn();
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const result = await handler.onPresenceUpdate(
      presence({
        activities: [spotifyActivity({ title: "Together Forever", artist: "Rick Astley" })],
      }),
    );

    expect(result.kind).toBe("started");
    expect(editEmbed).toHaveBeenCalledTimes(1);
    expect(editEmbed).toHaveBeenCalledWith(
      "user-1",
      "msg-1",
      expect.objectContaining({ flags: 32768, embeds: [] }),
    );
    // The edit carries components so a legacy embed message is replaced,
    // not left alongside a duplicate card.
    const payload = (editEmbed.mock.calls[0] as unknown[])?.[2] as {
      components?: unknown[];
    };
    expect(Array.isArray(payload.components)).toBe(true);
    expect(sendEmbed).toHaveBeenCalledTimes(1);
  });

  it("replaces the card only when editEmbed reports the old message missing", async () => {
    const sendEmbed = vi
      .fn<() => Promise<{ kind: "sent"; messageId: string }>>()
      .mockResolvedValueOnce({ kind: "sent", messageId: "msg-1" })
      .mockResolvedValue({ kind: "sent", messageId: "msg-2" });
    const editEmbed = vi.fn(async () => "missing" as const);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const result = await handler.onPresenceUpdate(
      presence({
        activities: [spotifyActivity({ title: "Together Forever" })],
      }),
    );

    expect(result.kind).toBe("started");
    expect(sendEmbed).toHaveBeenCalledTimes(2);
    expect(store.get("user-1")?.embedMessageId).toBe("msg-2");
    expect(store.get("user-1")?.cardPending).toBe(false);
  });

  it("keeps tracking the old card and skips sendEmbed when editEmbed reports unknown", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "unknown" as const);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const result = await handler.onPresenceUpdate(
      presence({
        activities: [spotifyActivity({ title: "Together Forever" })],
      }),
    );

    expect(result.kind).toBe("started");
    // No duplicate card: the possibly-surviving old message keeps being
    // tracked so stop/stale cleanup can still reach it.
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    const entry = store.get("user-1");
    expect(entry?.embedMessageId).toBe("msg-1");
    expect(entry?.cardPending).toBe(true);

    // Stopping while pending still deletes the tracked (old) card.
    const stopped = await handler.stopFor("user-1", "ended");
    expect(stopped?.kind).toBe("removed");
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "msg-1");
    expect(deleteEmbed).not.toHaveBeenCalledWith("user-1", "msg-2");
  });

  it("treats a thrown editEmbed as unknown and retries on the next update", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi
      .fn<() => Promise<"ok" | "missing" | "unknown">>()
      .mockRejectedValueOnce(new Error("socket hangup"))
      .mockResolvedValueOnce("ok");
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
    });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(
      presence({ activities: [spotifyActivity({ title: "Together Forever" })] }),
    );
    expect(store.get("user-1")?.cardPending).toBe(true);
    expect(sendEmbed).toHaveBeenCalledTimes(1);

    // Same track again: cardPending bypasses the fast path and retries.
    const retry = await handler.onPresenceUpdate(
      presence({ activities: [spotifyActivity({ title: "Together Forever" })] }),
    );
    expect(retry.kind).toBe("started");
    expect(editEmbed).toHaveBeenCalledTimes(2);
    expect(store.get("user-1")?.cardPending).toBe(false);
    expect(sendEmbed).toHaveBeenCalledTimes(1);
  });

  it("prunes a pending card through its tracked old message id", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "unknown" as const);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(1_000);
    let currentTime = 1_000;
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
      now: () => currentTime,
    });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(
      presence({ activities: [spotifyActivity({ title: "Together Forever" })] }),
    );
    expect(store.get("user-1")?.cardPending).toBe(true);

    currentTime = 5_000;
    const results = await handler.pruneStale();

    expect(results).toHaveLength(1);
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "msg-1");
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    expect(store.size()).toBe(0);
  });

  it("prunes stale entries and reports them", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(1_000);
    let currentTime = 1_000;
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
      now: () => currentTime,
    });

    await handler.onPresenceUpdate(presence());
    currentTime = 5_000;
    const results = await handler.pruneStale();

    expect(results).toHaveLength(1);
    expect(results[0]?.kind).toBe("removed");
    if (results[0]?.kind === "removed") {
      expect(results[0].reason).toBe("stale");
    }
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "msg-1");
    expect(store.size()).toBe(0);
  });

  it("stopFor clears the entry for a specific user with the requested reason", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const result = await handler.stopFor("user-1", "left");

    expect(result?.kind).toBe("removed");
    if (result?.kind !== "removed") return;
    expect(result.reason).toBe("left");
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "msg-1");
    expect(store.get("user-1")).toBeUndefined();
  });

  it("returns null from stopFor when there is no active entry", async () => {
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store });
    expect(await handler.stopFor("user-unknown", "ended")).toBeNull();
  });
});

describe("spotify now-playing delete retention", () => {
  it("retains the card reference when stop delete outcome is unknown, then retries", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const deleteEmbed = vi
      .fn<() => Promise<"ok" | "missing" | "unknown">>()
      .mockResolvedValueOnce("unknown")
      .mockResolvedValue("ok");
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed, deleteEmbed });

    await handler.onPresenceUpdate(presence());
    const stopped = await handler.onPresenceUpdate(
      presence({ activities: [{ type: ActivityType.Playing, name: "VS Code" }] }),
    );

    // The card may still exist: the reference is NOT dropped.
    expect(stopped?.kind).toBe("removed");
    if (stopped?.kind === "removed") {
      expect(stopped.cleanupPending).toBe(true);
    }
    const pending = store.get("user-1");
    expect(pending?.embedMessageId).toBe("msg-1");
    expect(pending?.stopping).toBe(true);

    // The next no-track presence update retries the same reference.
    const retry = await handler.onPresenceUpdate(
      presence({ activities: [{ type: ActivityType.Playing, name: "VS Code" }] }),
    );
    expect(retry.kind).toBe("removed");
    if (retry.kind === "removed") {
      expect(retry.cleanupPending).toBe(false);
    }
    expect(deleteEmbed).toHaveBeenLastCalledWith("user-1", "msg-1");
    expect(store.get("user-1")).toBeUndefined();
  });

  it("drops the reference immediately when the delete reports the card missing", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const deleteEmbed = vi.fn(async () => "missing" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed, deleteEmbed });

    await handler.onPresenceUpdate(presence());
    const stopped = await handler.stopFor("user-1", "ended");

    expect(stopped?.kind).toBe("removed");
    if (stopped?.kind === "removed") {
      expect(stopped.cleanupPending).toBe(false);
    }
    expect(store.get("user-1")).toBeUndefined();
  });

  it("keeps a stopping entry through prune and retries the delete next pass", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const deleteEmbed = vi
      .fn<() => Promise<"ok" | "missing" | "unknown">>()
      .mockResolvedValueOnce("unknown")
      .mockResolvedValueOnce("unknown")
      .mockResolvedValue("ok");
    const store = new NowPlayingStore(60_000);
    let currentTime = 1_000;
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
      now: () => currentTime,
    });

    await handler.onPresenceUpdate(presence());
    await handler.stopFor("user-1", "left");
    expect(store.get("user-1")?.stopping).toBe(true);

    // Not stale yet, but stopping entries are retried every pass.
    currentTime = 2_000;
    const first = await handler.pruneStale();
    expect(first).toHaveLength(1);
    expect(store.get("user-1")?.embedMessageId).toBe("msg-1");

    const second = await handler.pruneStale();
    expect(second).toHaveLength(1);
    expect(store.get("user-1")).toBeUndefined();
    expect(deleteEmbed).toHaveBeenCalledTimes(3);
  });

  it("clears stopping when the user resumes — the old card is edited, not duplicated", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "sent" as const, messageId: "msg-1" }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi
      .fn<() => Promise<"ok" | "missing" | "unknown">>()
      .mockResolvedValueOnce("unknown");
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
    });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(
      presence({ activities: [{ type: ActivityType.Playing, name: "VS Code" }] }),
    );
    expect(store.get("user-1")?.stopping).toBe(true);

    const resumed = await handler.onPresenceUpdate(presence());
    expect(resumed.kind).toBe("started");
    expect(editEmbed).toHaveBeenCalledWith("user-1", "msg-1", expect.anything());
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    const entry = store.get("user-1");
    expect(entry?.stopping).toBeUndefined();
    expect(entry?.embedMessageId).toBe("msg-1");
  });
});

describe("spotify now-playing per-user serialization", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it("serializes concurrent first presences into a single card send", async () => {
    const gate = deferred<NowPlayingSendResult>();
    const sendEmbed = vi.fn(() => gate.promise);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed });

    const first = handler.onPresenceUpdate(presence());
    const second = handler.onPresenceUpdate(presence({ displayName: "alice-2" }));
    // Let both reach the send gate, then release.
    await vi.waitFor(() => expect(sendEmbed).toHaveBeenCalledTimes(1));
    gate.resolve({ kind: "sent", messageId: "msg-1" });
    const [r1, r2] = await Promise.all([first, second]);

    expect(sendEmbed).toHaveBeenCalledTimes(1);
    expect(r1.kind).toBe("started");
    // The second update sees the settled entry and takes the fast path.
    expect(r2.kind).toBe("updated");
    expect(store.get("user-1")?.embedMessageId).toBe("msg-1");
  });

  it("a stop issued during an in-flight send is not lost", async () => {
    const gate = deferred<NowPlayingSendResult>();
    const sendEmbed = vi.fn(() => gate.promise);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed, deleteEmbed });

    const started = handler.onPresenceUpdate(presence());
    await vi.waitFor(() => expect(sendEmbed).toHaveBeenCalledTimes(1));
    const stopped = handler.stopFor("user-1", "left");
    gate.resolve({ kind: "sent", messageId: "msg-1" });
    await started;
    const result = await stopped;

    // The stop ran after the send settled and removed the new card.
    expect(result?.kind).toBe("removed");
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "msg-1");
    expect(store.get("user-1")).toBeUndefined();
  });

  it("a prune racing an in-flight update does not remove the fresh entry", async () => {
    const gate = deferred<NowPlayingSendResult>();
    const sendEmbed = vi.fn(() => gate.promise);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(1_000);
    let currentTime = 1_000;
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
      now: () => currentTime,
    });

    const started = handler.onPresenceUpdate(presence());
    await vi.waitFor(() => expect(sendEmbed).toHaveBeenCalledTimes(1));
    currentTime = 5_000; // entry looks stale by timestamp mid-flight
    const pruning = handler.pruneStale();
    gate.resolve({ kind: "sent", messageId: "msg-1" });
    await started;
    const results = await pruning;

    // pruneUser re-reads inside the chain: the settled entry is fresh.
    expect(results).toHaveLength(0);
    expect(store.get("user-1")?.embedMessageId).toBe("msg-1");
    expect(deleteEmbed).not.toHaveBeenCalled();
  });

  it("treats a thrown sendEmbed as an unknown outcome without losing the entry", async () => {
    const sendEmbed = vi.fn(async () => {
      throw new Error("socket hangup");
    });
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed });

    const result = await handler.onPresenceUpdate(presence());
    expect(result.kind).toBe("started");
    const entry = store.get("user-1");
    expect(entry?.track.title).toBe("Never Gonna Give You Up");
    expect(entry?.embedMessageId).toBeNull();
    expect(entry?.cardPending).toBe(true);
    expect(entry?.sendUnknown).toBe(true);

    // The next update does not blindly resend — the outcome was unknown.
    await handler.onPresenceUpdate(presence());
    expect(sendEmbed).toHaveBeenCalledTimes(1);
  });

  it("retries the send on the next update when the outcome was proven unsent", async () => {
    const sendEmbed = vi
      .fn<() => Promise<NowPlayingSendResult>>()
      .mockResolvedValueOnce({ kind: "unsent" })
      .mockResolvedValueOnce({ kind: "sent", messageId: "msg-9" });
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed });

    const first = await handler.onPresenceUpdate(presence());
    expect(first.kind).toBe("started");
    expect(store.get("user-1")?.embedMessageId).toBeNull();
    expect(store.get("user-1")?.sendUnknown).toBeUndefined();

    // `unsent` means nothing reached Discord, so the next update retries.
    const second = await handler.onPresenceUpdate(presence());
    expect(second.kind).toBe("started");
    expect(sendEmbed).toHaveBeenCalledTimes(2);
    expect(store.get("user-1")?.embedMessageId).toBe("msg-9");
    expect(store.get("user-1")?.cardPending).toBe(false);
  });

  it("serializes per user — different listeners proceed independently", async () => {
    const gateA = deferred<NowPlayingSendResult>();
    const sendEmbed = vi.fn((userId: string) =>
      userId === "user-1"
        ? gateA.promise
        : Promise.resolve({ kind: "sent" as const, messageId: "msg-b" }),
    );
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed });

    const a = handler.onPresenceUpdate(presence());
    const b = handler.onPresenceUpdate(presence({ userId: "user-2", displayName: "bob" }));
    await vi.waitFor(() => expect(sendEmbed).toHaveBeenCalledTimes(2));
    gateA.resolve({ kind: "sent", messageId: "msg-a" });
    await Promise.all([a, b]);

    expect(store.get("user-1")?.embedMessageId).toBe("msg-a");
    expect(store.get("user-2")?.embedMessageId).toBe("msg-b");
  });
});

describe("spotify now-playing unresolved send reconciliation", () => {
  const noTrack = { type: ActivityType.Playing, name: "VS Code" };

  it("stop reconciles the unresolved send: a located orphan is deleted, never orphaned", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const locateEmbed = vi.fn(async () => ({ kind: "found" as const, messageId: "orphan-1" }));
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
      locateEmbed,
      cardToken: (userId) => `tok-${userId}-1`,
    });

    await handler.onPresenceUpdate(presence());
    expect(store.get("user-1")?.sendUnknown).toBe(true);
    expect(store.get("user-1")?.unresolvedSendAt).toEqual(expect.any(Number));
    // The unresolved send's correlation token is retained for the scan.
    expect(store.get("user-1")?.cardToken).toBe("tok-user-1-1");

    // The counterexample from the re-audit: stop must NOT drop the only
    // record of a possibly-existing card.
    const stopped = await handler.stopFor("user-1", "ended");
    expect(stopped?.kind).toBe("removed");
    // Reconciliation is keyed on the per-attempt token — never on the
    // display name, which is forgeable in a shared channel.
    expect(locateEmbed).toHaveBeenCalledWith("user-1", "tok-user-1-1", expect.any(Number));
    // The located orphan is deleted through its adopted id.
    expect(deleteEmbed).toHaveBeenCalledWith("user-1", "orphan-1");
    expect(store.get("user-1")).toBeUndefined();

    // Resume is a clean slate: a fresh send is safe because the orphan
    // was proven located-and-deleted.
    await handler.onPresenceUpdate(presence());
    expect(sendEmbed).toHaveBeenCalledTimes(2);
  });

  it("keeps a tombstone when reconciliation is inconclusive, then adopts the orphan on resume", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const editEmbed = vi.fn(async () => "ok" as const);
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const locateEmbed = vi
      .fn<
        () => Promise<
          { kind: "found"; messageId: string } | { kind: "absent" } | { kind: "unknown" }
        >
      >()
      .mockResolvedValueOnce({ kind: "unknown" })
      .mockResolvedValueOnce({ kind: "unknown" })
      .mockResolvedValue({ kind: "found", messageId: "orphan-1" });
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      deleteEmbed,
      locateEmbed,
    });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(presence({ activities: [noTrack] }));

    // Stop could not prove the outcome: the unresolved state survives
    // as a stopping tombstone instead of being discarded.
    const tombstone = store.get("user-1");
    expect(tombstone?.stopping).toBe(true);
    expect(tombstone?.sendUnknown).toBe(true);
    expect(tombstone?.embedMessageId).toBeNull();

    // Prune retries the reconciliation every pass while inconclusive.
    const pruned = await handler.pruneStale();
    expect(pruned).toHaveLength(1);
    expect(store.get("user-1")?.stopping).toBe(true);

    // Resume: the scan now finds the orphan — its id is adopted and the
    // card is edited in place. No resend, no duplicate.
    const resumed = await handler.onPresenceUpdate(presence());
    expect(resumed.kind).toBe("started");
    expect(editEmbed).toHaveBeenCalledWith("user-1", "orphan-1", expect.anything());
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    const entry = store.get("user-1");
    expect(entry?.embedMessageId).toBe("orphan-1");
    expect(entry?.sendUnknown).toBeUndefined();
    expect(entry?.stopping).toBeUndefined();
    expect(entry?.cardPending).toBe(false);
  });

  it("resumes with a fresh send only after the scan proves no orphan exists", async () => {
    const sendEmbed = vi
      .fn<() => Promise<NowPlayingSendResult>>()
      .mockResolvedValueOnce({ kind: "unknown" })
      .mockResolvedValueOnce({ kind: "sent", messageId: "msg-9" });
    const locateEmbed = vi
      .fn<() => Promise<NowPlayingLocateResult>>()
      .mockResolvedValue({ kind: "absent" });
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
      locateEmbed,
    });

    await handler.onPresenceUpdate(presence());
    // Tombstone formed while the scan was inconclusive.
    locateEmbed.mockResolvedValueOnce({ kind: "unknown" });
    await handler.onPresenceUpdate(presence({ activities: [noTrack] }));
    expect(store.get("user-1")?.stopping).toBe(true);

    // On resume the bounded scan proves absence — resend is safe.
    const resumed = await handler.onPresenceUpdate(presence());
    expect(resumed.kind).toBe("started");
    expect(sendEmbed).toHaveBeenCalledTimes(2);
    expect(store.get("user-1")?.embedMessageId).toBe("msg-9");
    expect(deleteEmbed).not.toHaveBeenCalled();
  });

  it("keeps resend suppressed while reconciliation stays unknown — no unconditional resend", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const locateEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed, locateEmbed });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(presence({ activities: [noTrack] }));
    expect(store.get("user-1")?.stopping).toBe(true);

    // Resume with the scan still inconclusive: the user is tracked but
    // NO card is posted — suppression beats a possible duplicate.
    const resumed = await handler.onPresenceUpdate(presence());
    expect(resumed.kind).toBe("started");
    expect(sendEmbed).toHaveBeenCalledTimes(1);
    const entry = store.get("user-1");
    expect(entry?.embedMessageId).toBeNull();
    expect(entry?.sendUnknown).toBe(true);
    expect(entry?.cardPending).toBe(true);
    // The entry is live again (not stopping) but stays suppressed.
    expect(entry?.stopping).toBeUndefined();
  });

  it("retains the adopted orphan id when its delete outcome is unknown", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const deleteEmbed = vi
      .fn<() => Promise<"ok" | "missing" | "unknown">>()
      .mockResolvedValueOnce("unknown")
      .mockResolvedValue("ok");
    const locateEmbed = vi.fn(async () => ({ kind: "found" as const, messageId: "orphan-1" }));
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
      locateEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const stopped = await handler.stopFor("user-1", "ended");
    expect(stopped?.kind).toBe("removed");
    if (stopped?.kind === "removed") {
      expect(stopped.cleanupPending).toBe(true);
    }

    // The tombstone now carries the ADOPTED id — later deletes target it
    // directly and never need the locator again.
    const pending = store.get("user-1");
    expect(pending?.embedMessageId).toBe("orphan-1");
    expect(pending?.stopping).toBe(true);
    expect(pending?.sendUnknown).toBeUndefined();

    const retried = await handler.stopFor("user-1", "ended");
    expect(retried?.kind).toBe("removed");
    expect(deleteEmbed).toHaveBeenLastCalledWith("user-1", "orphan-1");
    expect(locateEmbed).toHaveBeenCalledTimes(1);
    expect(store.get("user-1")).toBeUndefined();
  });

  it("drops the entry without deleting when the scan proves absence at stop", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const deleteEmbed = vi.fn(async () => "ok" as const);
    const locateEmbed = vi.fn(async () => ({ kind: "absent" as const }));
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      deleteEmbed,
      locateEmbed,
    });

    await handler.onPresenceUpdate(presence());
    const stopped = await handler.stopFor("user-1", "ended");
    expect(stopped?.kind).toBe("removed");
    if (stopped?.kind === "removed") {
      expect(stopped.cleanupPending).toBe(false);
    }
    // Proven absence: nothing to delete, entry released immediately.
    expect(deleteEmbed).not.toHaveBeenCalled();
    expect(store.get("user-1")).toBeUndefined();
  });

  it("treats a missing locator as unknown — fail-safe suppression", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({ store, sendEmbed });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(presence({ activities: [noTrack] }));
    // No locateEmbed dep: the unresolved state still survives as a
    // tombstone rather than being discarded.
    expect(store.get("user-1")?.stopping).toBe(true);
    expect(store.get("user-1")?.sendUnknown).toBe(true);
  });

  it("keeps the unresolved token stable while suppressed — it is never overwritten without a dispatch", async () => {
    const sendEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const locateEmbed = vi.fn(async () => ({ kind: "unknown" as const }));
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      locateEmbed,
      cardToken: (userId) => `tok-${userId}-fixed`,
    });

    await handler.onPresenceUpdate(presence());
    const token = store.get("user-1")?.cardToken;
    expect(token).toBe("tok-user-1-fixed");

    // Continuous suppression: presence updates and a stop/resume cycle
    // must NOT mint or lose the token — the orphan still carries it.
    await handler.onPresenceUpdate(
      presence({ activities: [spotifyActivity({ title: "Other Song" })] }),
    );
    await handler.onPresenceUpdate(presence({ activities: [noTrack] }));
    await handler.onPresenceUpdate(presence());
    expect(store.get("user-1")?.cardToken).toBe(token);
    expect(sendEmbed).toHaveBeenCalledTimes(1);
  });

  it("mints a distinct token per send attempt and reuses the entry token across edits", async () => {
    let minted = 0;
    const payloadTokens = (call: unknown[]): string[] => {
      // sendEmbed(userId, payload, listener) vs editEmbed(userId, id, payload)
      // — pick whichever argument carries the components payload.
      const payload = call.find(
        (arg): arg is { components: unknown } =>
          typeof arg === "object" && arg !== null && "components" in arg,
      );
      return payload === undefined
        ? []
        : collectComponentText(payload.components).filter((t) => t.includes("attempt-"));
    };
    const sendEmbed = vi
      .fn()
      .mockResolvedValueOnce({ kind: "sent" as const, messageId: "m-1" })
      .mockResolvedValueOnce({ kind: "sent" as const, messageId: "m-2" });
    // First edit reports the card missing → the entry falls through to a
    // fresh send, which must carry a NEW attempt token.
    const editEmbed = vi.fn(async () => "missing" as const);
    const store = new NowPlayingStore(60_000);
    const handler = createSpotifyNowPlayingHandler({
      store,
      sendEmbed,
      editEmbed,
      cardToken: () => `attempt-${++minted}`,
    });

    await handler.onPresenceUpdate(presence());
    await handler.onPresenceUpdate(
      presence({ activities: [spotifyActivity({ title: "Second Song" })] }),
    );

    expect(sendEmbed).toHaveBeenCalledTimes(2);
    const sendTokens = sendEmbed.mock.calls.map(payloadTokens);
    expect(sendTokens[0]?.join()).toContain("attempt-1");
    expect(sendTokens[1]?.join()).toContain("attempt-2");
    // The edit reused the first attempt's token — the tracked card kept
    // its identity — and minted nothing extra.
    const editTokens = editEmbed.mock.calls.map(payloadTokens);
    expect(editTokens[0]?.join()).toContain("attempt-1");
    expect(minted).toBe(2);
  });
});
