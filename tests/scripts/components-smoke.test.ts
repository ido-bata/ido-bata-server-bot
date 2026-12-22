import type { APIMessage } from "discord-api-types/v10";
import { describe, expect, it, vi } from "vitest";
import { COMPONENTS_V2_FLAG } from "../../src/lib/components/constants.js";
import {
  buildSmokeColorModal,
  buildSmokeComponents,
  ComponentsSmokeVerifier,
  createSmokeRunId,
  SMOKE_EXPECTED_COLOR,
  SmokeHarness,
  type SmokeInteraction,
} from "../../src/scripts/components-smoke.js";
import { collectComponentText } from "../lib/component-text.js";

const GUILD = "guild-1";
const CHANNEL = "channel-1";
const RUN = "run-abc123";
const MESSAGE = "msg-999";

function makeVerifier(runId = RUN): ComponentsSmokeVerifier {
  return new ComponentsSmokeVerifier({ guildId: GUILD, channelId: CHANNEL, runId });
}

function fakeRawMessage(overrides: Record<string, unknown> = {}): APIMessage {
  const components = buildSmokeComponents(makeVerifier());
  return {
    id: MESSAGE,
    flags: COMPONENTS_V2_FLAG,
    components,
    ...overrides,
  } as unknown as APIMessage;
}

function fieldsWithColor(value: number | null): {
  getField: (customId: string) => { type: number; value?: unknown } | undefined;
} {
  return {
    getField: (customId: string) =>
      customId === makeVerifier().colorFieldId ? { type: 28, value } : undefined,
  };
}

function buttonIx(verifier: ComponentsSmokeVerifier, kind: "page" | "color"): SmokeInteraction {
  return {
    kind: "button",
    customId: kind === "page" ? verifier.pageButtonId : verifier.colorButtonId,
    messageId: MESSAGE,
    channelId: CHANNEL,
    guildId: GUILD,
    userId: "user-1",
  };
}

describe("ComponentsSmokeVerifier ownership", () => {
  it("accepts interactions bound to this run's message, channel and guild", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    expect(verifier.owns(buttonIx(verifier, "page"))).toBe(true);
    expect(
      verifier.owns({
        kind: "menuAction",
        customId: verifier.menuItemId,
        messageId: MESSAGE,
        channelId: CHANNEL,
        guildId: GUILD,
        userId: "user-1",
      }),
    ).toBe(true);
    expect(
      verifier.owns({
        kind: "modalSubmit",
        customId: verifier.modalSubmitId,
        channelId: CHANNEL,
        guildId: GUILD,
        userId: "user-1",
      }),
    ).toBe(true);
  });

  it("rejects interactions from a different run, message, channel or guild", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    const stale = makeVerifier("old-run");
    expect(verifier.owns({ ...buttonIx(stale, "page"), customId: stale.pageButtonId })).toBe(false);
    expect(verifier.owns({ ...buttonIx(verifier, "page"), messageId: "msg-old" })).toBe(false);
    expect(verifier.owns({ ...buttonIx(verifier, "page"), channelId: "other" })).toBe(false);
    expect(verifier.owns({ ...buttonIx(verifier, "page"), guildId: "other" })).toBe(false);
    // Before the send resolves nothing is owned.
    const fresh = makeVerifier();
    expect(fresh.owns(buttonIx(fresh, "page"))).toBe(false);
  });
});

describe("ComponentsSmokeVerifier send/edit verification", () => {
  it("passes send and edit only when the fetched message proves this run", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    const sent = verifier.verifySentMessage(fakeRawMessage());
    expect(sent.pass).toBe(true);

    const edited = fakeRawMessage({
      components: buildSmokeComponents(makeVerifier(), "## V2 smoke — page 2"),
    });
    const edit = verifier.verifyEditedMessage(edited);
    expect(edit.pass).toBe(true);
    expect(verifier.complete).toBe(false); // modal + menu still pending
  });

  it("fails send when the message lacks the V2 flag, run marker, or thumbnail size", () => {
    const noFlag = makeVerifier();
    noFlag.markSent(MESSAGE);
    expect(noFlag.verifySentMessage(fakeRawMessage({ flags: 64 })).pass).toBe(false);

    const noMarker = makeVerifier();
    noMarker.markSent(MESSAGE);
    const foreign = fakeRawMessage({
      components: buildSmokeComponents(makeVerifier("other-run")),
    });
    expect(noMarker.verifySentMessage(foreign).pass).toBe(false);

    const noSize = makeVerifier();
    noSize.markSent(MESSAGE);
    const components = JSON.parse(JSON.stringify(buildSmokeComponents(noSize)));
    const stripSize = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const entry of node) stripSize(entry);
        return;
      }
      if (node && typeof node === "object") {
        const rec = node as Record<string, unknown>;
        delete rec.size;
        Object.values(rec).forEach(stripSize);
      }
    };
    stripSize(components);
    expect(noSize.verifySentMessage(fakeRawMessage({ components })).pass).toBe(false);

    const wrongId = makeVerifier();
    wrongId.markSent(MESSAGE);
    expect(wrongId.verifySentMessage(fakeRawMessage({ id: "msg-other" })).pass).toBe(false);
    expect(wrongId.verifySentMessage(null).pass).toBe(false);
  });

  it("keeps the first verdict — a later contradictory check cannot flip it", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.verifySentMessage(fakeRawMessage());
    const flipped = verifier.verifySentMessage(fakeRawMessage({ flags: 0 }));
    expect(flipped.pass).toBe(true);
    expect(verifier.status().results.send?.pass).toBe(true);
  });
});

describe("ComponentsSmokeVerifier modal color check", () => {
  it("passes with the expected default color and records custom values distinctly", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.markModalOpened();
    const result = verifier.evaluateColorSubmit(fieldsWithColor(SMOKE_EXPECTED_COLOR));
    expect(result.pass).toBe(true);
    expect(result.detail).toContain("expected default");

    const custom = makeVerifier();
    custom.markSent(MESSAGE);
    custom.markModalOpened();
    const customResult = custom.evaluateColorSubmit(fieldsWithColor(0x123456));
    expect(customResult.pass).toBe(true);
    expect(customResult.detail).toContain("custom value");
    expect(customResult.detail).toContain("123456");
  });

  it("records an unset (null) color distinctly without passing", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.markModalOpened();
    const result = verifier.evaluateColorSubmit(fieldsWithColor(null));
    expect(result.pass).toBe(false);
    expect(result.detail).toContain("unset");
    expect(verifier.status().ignored.join(" ")).toContain("unset");
    // The modal can be reopened and resubmitted.
    verifier.markModalOpened();
    expect(verifier.evaluateColorSubmit(fieldsWithColor(SMOKE_EXPECTED_COLOR)).pass).toBe(true);
  });

  it("fails when a submit arrives without this run's modal being open", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    const result = verifier.evaluateColorSubmit(fieldsWithColor(SMOKE_EXPECTED_COLOR));
    expect(result.pass).toBe(false);
    expect(result.detail).toContain("without an open modal");
  });

  it("binds the modal custom_id and color field to this run", () => {
    const verifier = makeVerifier();
    const modal = buildSmokeColorModal(verifier);
    expect(modal.custom_id).toBe(verifier.modalSubmitId);
    expect(modal.custom_id).toContain(RUN);
    const serialized = JSON.stringify(modal);
    expect(serialized).toContain(verifier.colorFieldId);
    expect(serialized).toContain(String(SMOKE_EXPECTED_COLOR));
  });
});

describe("ComponentsSmokeVerifier menu + completion", () => {
  it("passes menu only via verifyMenuAction and completes when all four pass", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.verifySentMessage(fakeRawMessage());
    verifier.verifyEditedMessage(
      fakeRawMessage({
        components: buildSmokeComponents(makeVerifier(), "## V2 smoke — page 2"),
      }),
    );
    verifier.markModalOpened();
    verifier.evaluateColorSubmit(fieldsWithColor(SMOKE_EXPECTED_COLOR));
    expect(verifier.complete).toBe(false);
    verifier.verifyMenuAction({
      kind: "menuAction",
      customId: verifier.menuItemId,
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: GUILD,
      userId: "user-1",
    });
    expect(verifier.complete).toBe(true);
  });
});

describe("SmokeHarness lifecycle", () => {
  function makeHarness(
    overrides: { deleteMessage?: (id: string) => Promise<void>; timeoutMs?: number } = {},
  ) {
    const verifier = makeVerifier();
    const logs: string[] = [];
    const deleted: string[] = [];
    const destroyed = vi.fn();
    const exited: number[] = [];
    const harness = new SmokeHarness(
      {
        verifier,
        deleteMessage:
          overrides.deleteMessage ??
          (async (id: string) => {
            deleted.push(id);
          }),
        destroyClient: destroyed,
        log: (line) => logs.push(line),
        exit: (code) => exited.push(code),
      },
      overrides.timeoutMs ?? 60_000,
    );
    return { harness, verifier, logs, deleted, destroyed, exited };
  }

  it("finish deletes this run's message, destroys the client, and resolves the code", async () => {
    const { harness, verifier, deleted, destroyed } = makeHarness();
    harness.markSent(MESSAGE);
    verifier.verifySentMessage(fakeRawMessage());
    const code = await harness.finish(0);
    expect(code).toBe(0);
    expect(deleted).toEqual([MESSAGE]);
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(harness.isFinished).toBe(true);
    // Second finish is a no-op — cleanup runs exactly once.
    await harness.finish(1);
    expect(deleted).toEqual([MESSAGE]);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it("surfaces a message-delete failure explicitly and still exits", async () => {
    const { harness, logs } = makeHarness({
      deleteMessage: async () => {
        throw new Error("403 Missing Access");
      },
    });
    harness.markSent(MESSAGE);
    const code = await harness.finish(1);
    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("cleanup: FAILED to delete smoke message msg-999");
    expect(logs.join("\n")).toContain("403 Missing Access");
  });

  it("skips deletion when nothing was sent", async () => {
    const { harness, deleted, destroyed } = makeHarness();
    const code = await harness.finish(1);
    expect(code).toBe(1);
    expect(deleted).toEqual([]);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it("timeout routes through the same finish path", async () => {
    const { harness, deleted, destroyed, exited, logs } = makeHarness({ timeoutMs: 20 });
    harness.markSent(MESSAGE);
    await vi.waitFor(() => expect(exited).toEqual([1]), { timeout: 2000 });
    expect(logs.join("\n")).toContain("timed out");
    expect(deleted).toEqual([MESSAGE]);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });
});

describe("smoke payload shape", () => {
  it("embeds the run id in every interactive custom_id", () => {
    const verifier = makeVerifier();
    const serialized = JSON.stringify(buildSmokeComponents(verifier));
    expect(serialized).toContain(verifier.pageButtonId);
    expect(serialized).toContain(verifier.colorButtonId);
    expect(serialized).toContain(verifier.menuItemId);
    expect(serialized).toContain(RUN);
    // Explicit thumbnail size is part of the contract under test.
    expect(serialized).toContain('"size":4');
  });

  it("run ids are unique per invocation", () => {
    expect(createSmokeRunId()).not.toBe(createSmokeRunId());
  });

  it("collectComponentText still finds the header and bodies", () => {
    const verifier = makeVerifier();
    const text = collectComponentText(buildSmokeComponents(verifier)).join("\n");
    expect(text).toContain(`## V2 smoke — page 1 (${RUN})`);
    expect(text).toContain("container body");
    expect(text).toContain("alpha body");
  });
});
