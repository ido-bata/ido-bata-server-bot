import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachPersistenceAuthorization,
  createSessionEngagement,
  isRevokedForTesting,
  type PersistenceAuthorization,
  persistSessionAttendance,
  recordAttendance,
  resetTimekeeperPersistenceState,
} from "../../src/features/timekeeper/engagement.js";
import { createLocalFileStorage } from "../../src/lib/storage/drivers/local.js";
import type { StorageDriver } from "../../src/lib/storage/types.js";

function permitAuth(): PersistenceAuthorization {
  return { authorize: async () => ({ ok: true }) };
}

function denyAuth(): PersistenceAuthorization {
  return { authorize: async () => ({ ok: false }) };
}

describe("timekeeper consent gate", () => {
  let dir: string;
  let cleanup: () => void;
  let detach: () => void = () => undefined;
  // `process.cwd()` is process-global; Vitest reuses a single worker for
  // every test file, so we must capture and restore it to avoid leaking
  // a deleted path into later tests in the same worker (any subsequent
  // file lookup that resolves a relative path would ENOENT).
  let originalCwd: string;
  let driver: StorageDriver;

  beforeEach(() => {
    originalCwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), "timekeeper-gate-"));
    driver = createLocalFileStorage({ root: join(dir, "data") });
    cleanup = () => rmSync(dir, { recursive: true, force: true });
    process.chdir(dir);
    resetTimekeeperPersistenceState();
  });

  afterEach(() => {
    detach();
    resetTimekeeperPersistenceState();
    // Restore BEFORE cleanup so the recursive `rmSync` does not see the
    // worker as standing in the directory it is about to delete.
    process.chdir(originalCwd);
    cleanup();
  });

  it("does not persist attendance when authorize returns ok:false", async () => {
    detach = attachPersistenceAuthorization(denyAuth(), () => () => undefined);

    const session = await createSessionEngagement("session-1", { driver });
    await recordAttendance(session, "user-1", "2026-04-01");

    // In-memory map is gated; nothing should land.
    expect(session.attendanceDatesByUserId.has("user-1")).toBe(false);
  });

  it("persists attendance when authorize returns ok:true", async () => {
    detach = attachPersistenceAuthorization(permitAuth(), () => () => undefined);

    const session = await createSessionEngagement("session-1", { driver });
    await recordAttendance(session, "user-1", "2026-04-01");

    expect(session.attendanceDatesByUserId.get("user-1")?.has("2026-04-01")).toBe(true);
  });

  it("skips persistence when there is no auth wired (fail-closed)", async () => {
    // Intentionally NOT calling attachPersistenceAuthorization.
    const session = await createSessionEngagement("session-1", { driver });
    await recordAttendance(session, "user-1", "2026-04-01");
    expect(session.attendanceDatesByUserId.has("user-1")).toBe(false);
  });

  it("subscribes to revoke events and disables future persistence", async () => {
    // Capture the listener through a mutable wrapper so we can fire the
    // `kind === "revoke"` branch from outside `attachPersistenceAuthorization`.
    const captured: { listener: ((event: { kind?: string; subjectId?: string }) => void) | null } =
      {
        listener: null,
      };
    detach = attachPersistenceAuthorization(permitAuth(), (listener) => {
      captured.listener = listener as unknown as (event: {
        kind?: string;
        subjectId?: string;
      }) => void;
      return () => undefined;
    });

    const session = await createSessionEngagement("session-1", { driver });
    await recordAttendance(session, "user-1", "2026-04-01");
    expect(session.attendanceDatesByUserId.has("user-1")).toBe(true);

    // Emit a revoke event for the same user. The persistence layer only
    // inspects `event.kind === "revoke"` and `event.subjectId`, so the
    // remaining fields are irrelevant to this assertion.
    const fire = captured.listener;
    if (!fire) {
      throw new Error("subscribe never invoked the test listener");
    }
    fire({ kind: "revoke", subjectId: "user-1" });
    expect(isRevokedForTesting("user-1")).toBe(true);

    await recordAttendance(session, "user-1", "2026-04-02");
    // The second attendance was added to the in-memory map only via the
    // permit-all path; persistence itself was skipped because of the
    // revoke flag. We assert via the persist path:
    await persistSessionAttendance(session, "2026-04-02");
    const raw = await import("node:fs").then((fs) =>
      fs.promises.readFile(join(dir, "data", "timekeeper-history.json"), "utf8"),
    );
    const parsed = JSON.parse(raw) as Record<string, string[]>;
    expect(parsed["user-1"]).toEqual(["2026-04-01"]);
  });

  it("persistSessionAttendance writes only the authorized subset", async () => {
    detach = attachPersistenceAuthorization(
      {
        authorize: async (subjectId) => ({ ok: subjectId === "user-1" }),
      },
      () => () => undefined,
    );

    const session = await createSessionEngagement("session-1", { driver });
    session.checkInsByUserId.set("user-1", new Set([2]));
    session.checkInsByUserId.set("user-2", new Set([2]));

    await persistSessionAttendance(session, "2026-04-01");

    const raw = await import("node:fs").then((fs) =>
      fs.promises.readFile(join(dir, "data", "timekeeper-history.json"), "utf8"),
    );
    const parsed = JSON.parse(raw) as Record<string, string[]>;
    expect(parsed["user-1"]).toEqual(["2026-04-01"]);
    expect(parsed["user-2"]).toBeUndefined();
  });

  it("persistSessionAttendance is a no-op without an auth wired", async () => {
    // No attachPersistenceAuthorization.
    const session = await createSessionEngagement("session-1", { driver });
    session.checkInsByUserId.set("user-1", new Set([2]));
    await persistSessionAttendance(session, "2026-04-01");
    const exists = await import("node:fs").then((fs) =>
      fs.promises
        .access(join(dir, "data", "timekeeper-history.json"))
        .then(() => true)
        .catch(() => false),
    );
    expect(exists).toBe(false);
  });
});
