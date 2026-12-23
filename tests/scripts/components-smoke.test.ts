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
  SmokeRunController,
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
    verifier.markModalOpened("user-1");
    expect(
      verifier.owns({
        kind: "modalSubmit",
        customId: verifier.modalSubmitId,
        messageId: MESSAGE,
        channelId: CHANNEL,
        guildId: GUILD,
        userId: "user-1",
      }),
    ).toBe(true);
  });

  it("rejects modal submits from another user, message, or modal", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.markModalOpened("user-1");
    const submit = {
      kind: "modalSubmit" as const,
      customId: verifier.modalSubmitId,
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: GUILD,
      userId: "user-1",
    };
    expect(verifier.owns(submit)).toBe(true);
    // A different user cannot satisfy this run's modal.
    expect(verifier.owns({ ...submit, userId: "user-2" })).toBe(false);
    // A submit bound to a different message is not this run's modal.
    expect(verifier.owns({ ...submit, messageId: "msg-other" })).toBe(false);
    // A different modal custom_id under the same run prefix is rejected.
    expect(verifier.owns({ ...submit, customId: `${verifier.menuPrefix}x` })).toBe(false);
    // Without an opened modal, no submit is owned.
    const unopened = makeVerifier();
    unopened.markSent(MESSAGE);
    expect(unopened.owns(submit)).toBe(false);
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
  it("passes only with the exact expected color value", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.markModalOpened("user-1");
    const result = verifier.evaluateColorSubmit(fieldsWithColor(SMOKE_EXPECTED_COLOR));
    expect(result.pass).toBe(true);
    expect(result.detail).toContain("expected");
  });

  it("fails a non-null color that differs from the expected value", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.markModalOpened("user-1");
    const result = verifier.evaluateColorSubmit(fieldsWithColor(0x123456));
    expect(result.pass).toBe(false);
    expect(result.detail).toContain("123456");
    expect(result.detail).toContain("expected");
    // First verdict wins — the wrong color cannot be overwritten by PASS.
    expect(verifier.status().results.modal?.pass).toBe(false);
  });

  it("records an unset (null) color distinctly without passing", () => {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    verifier.markModalOpened("user-1");
    const result = verifier.evaluateColorSubmit(fieldsWithColor(null));
    expect(result.pass).toBe(false);
    expect(result.detail).toContain("unset");
    expect(verifier.status().ignored.join(" ")).toContain("unset");
    // The modal can be reopened and resubmitted.
    verifier.markModalOpened("user-1");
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
    verifier.markModalOpened("user-1");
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

describe("SmokeRunController completion ordering", () => {
  function makeController() {
    const verifier = makeVerifier();
    verifier.markSent(MESSAGE);
    const finish = vi.fn(async (code: number) => code);
    const exited: number[] = [];
    const controller = new SmokeRunController(verifier, finish, (code) => exited.push(code));
    const ops = {
      applyPageEdit: vi.fn(async () =>
        fakeRawMessage({
          components: buildSmokeComponents(makeVerifier(), "## V2 smoke — page 2"),
        }),
      ),
      openColorModal: vi.fn(async () => undefined),
      reply: vi.fn(async () => undefined),
    };
    return { verifier, controller, finish, exited, ops };
  }

  function interactions(verifier: ComponentsSmokeVerifier) {
    return {
      pageButton: buttonIx(verifier, "page"),
      colorButton: buttonIx(verifier, "color"),
      menu: {
        kind: "menuAction" as const,
        customId: verifier.menuItemId,
        messageId: MESSAGE,
        channelId: CHANNEL,
        guildId: GUILD,
        userId: "user-1",
      },
      modalSubmit: {
        kind: "modalSubmit" as const,
        customId: verifier.modalSubmitId,
        messageId: MESSAGE,
        channelId: CHANNEL,
        guildId: GUILD,
        userId: "user-1",
        fields: fieldsWithColor(SMOKE_EXPECTED_COLOR),
      },
    };
  }

  it("reaches finish(0) when edit is the LAST check — every ordering works", async () => {
    // Regression: previously only menu/modal paths consulted `complete`,
    // so an edit-last ordering ran to the timeout with all checks green.
    const { verifier, controller, finish, exited, ops } = makeController();
    const ix = interactions(verifier);
    controller.noteSentVerified(fakeRawMessage());
    await controller.handleButton(ix.colorButton, ops);
    await controller.handleModalSubmit(ix.modalSubmit, ops);
    await controller.handleMenuAction(ix.menu, ops);
    expect(finish).not.toHaveBeenCalled();
    await controller.handleButton(ix.pageButton, ops);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(0);
    await controller.completion;
    expect(exited).toEqual([0]);
  });

  it("completes for the send→modal→menu→edit ordering too", async () => {
    const { verifier, controller, finish, ops } = makeController();
    const ix = interactions(verifier);
    controller.noteSentVerified(fakeRawMessage());
    await controller.handleButton(ix.colorButton, ops);
    await controller.handleModalSubmit(ix.modalSubmit, ops);
    await controller.handleMenuAction(ix.menu, ops);
    await controller.handleButton(ix.pageButton, ops);
    expect(finish).toHaveBeenCalledWith(0);
    expect(verifier.complete).toBe(true);
  });

  it("does not finish early and ignores foreign interactions", async () => {
    const { verifier, controller, finish, ops } = makeController();
    const ix = interactions(verifier);
    await controller.handleButton({ ...ix.pageButton, messageId: "foreign" }, ops);
    await controller.handleModalSubmit({ ...ix.modalSubmit, userId: "user-2" }, ops);
    expect(finish).not.toHaveBeenCalled();
    expect(verifier.complete).toBe(false);
  });
});

describe("SmokeHarness shared completion", () => {
  it("a second finish during cleanup awaits the same promise — exit cannot overtake cleanup", async () => {
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((res) => {
      releaseDelete = res;
    });
    const deleted: string[] = [];
    const destroyed = vi.fn();
    const verifier = makeVerifier();
    const harness = new SmokeHarness(
      {
        verifier,
        deleteMessage: async (id: string) => {
          await deleteGate;
          deleted.push(id);
        },
        destroyClient: destroyed,
        log: () => undefined,
        exit: () => undefined,
      },
      60_000,
    );
    harness.markSent(MESSAGE);

    const first = harness.finish(0);
    // A concurrent finish(1) (e.g. the timeout path) must NOT resolve
    // before the in-flight cleanup completes.
    const second = harness.finish(1);
    let secondResolved = false;
    void second.then(() => {
      secondResolved = true;
    });
    await Promise.resolve();
    expect(secondResolved).toBe(false);
    releaseDelete();
    const [codeA, codeB] = await Promise.all([first, second]);
    // First caller's code wins; both callers get the same result.
    expect(codeA).toBe(0);
    expect(codeB).toBe(0);
    expect(deleted).toEqual([MESSAGE]);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });
});
