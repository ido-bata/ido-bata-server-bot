import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MetricsRegistry } from "../../src/features/health-metrics/registry.js";
import {
  createHealthMetricsServer,
  type HealthMetricsServerHandle,
} from "../../src/features/health-metrics/server.js";

const HOST = "127.0.0.1";
const EPHEMERAL_PORT = 0;
const FAKE_TOKEN =
  "MTIzNDU2Nzg5MC5hYmNkZWYuMTIzNDU2Nzg5MA.GhIjKl.MnOpQrStUvWxYzAbCdEfGhIjKlMnOpQrStUvWx";

type TestHandle = {
  server: HealthMetricsServerHandle;
  registry: MetricsRegistry;
};

async function startServer(getUptimeSec?: () => number): Promise<TestHandle> {
  const registry = new MetricsRegistry(getUptimeSec ? { getUptimeSec } : undefined);
  const server = await createHealthMetricsServer({
    host: HOST,
    port: EPHEMERAL_PORT,
    registry,
  });
  return { server, registry };
}

describe("health-metrics HTTP server", () => {
  let handle: TestHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.server.close();
      handle = null;
    }
    delete process.env.DISCORD_TOKEN;
  });

  it("binds to an ephemeral port when port=0", async () => {
    handle = await startServer();
    expect(handle.server.port).toBeGreaterThan(0);
    expect(handle.server.port).toBeLessThan(65536);
  });

  describe("GET /health", () => {
    it("returns 200 with status:ok, uptime_sec, and discord_ws", async () => {
      handle = await startServer(() => 13);
      handle.registry.setDiscordWsConnected(true);

      const res = await fetch(`http://${HOST}:${handle.server.port}/health`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");

      const body = (await res.json()) as {
        status: string;
        uptime_sec: number;
        discord_ws: string;
        storage_lease: string;
      };
      expect(body).toEqual({
        status: "ok",
        uptime_sec: 13,
        discord_ws: "connected",
        storage_lease: "not_held",
      });
    });

    it("reports discord_ws:disconnected when the registry says so", async () => {
      handle = await startServer(() => 0);
      handle.registry.setDiscordWsConnected(false);

      const body = await getJson(`/health`);
      expect(body).toMatchObject({
        status: "ok",
        uptime_sec: 0,
        discord_ws: "disconnected",
      });
    });

    it("clamps negative uptime to zero", async () => {
      handle = await startServer(() => -5);
      handle.registry.setDiscordWsConnected(true);

      const body = await getJson(`/health`);
      expect(body).toMatchObject({ uptime_sec: 0 });
    });

    async function getJson(path: string): Promise<Record<string, unknown>> {
      const res = await fetch(`http://${HOST}:${handle!.server.port}${path}`);
      return (await res.json()) as Record<string, unknown>;
    }
  });

  describe("GET /ready", () => {
    it("returns 503 until both the lease and the gateway are up", async () => {
      handle = await startServer(() => 0);

      const res = await fetch(`http://${HOST}:${handle.server.port}/ready`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { status: string; storage_lease: string };
      expect(body.status).toBe("not_ready");
      expect(body.storage_lease).toBe("not_held");
    });

    it("returns 503 when the lease is held but the gateway is down", async () => {
      handle = await startServer(() => 0);
      handle.registry.setStorageLeaseHeld(true);

      const res = await fetch(`http://${HOST}:${handle.server.port}/ready`);
      expect(res.status).toBe(503);
    });

    it("returns 200 only when the lease is held and the gateway is connected", async () => {
      handle = await startServer(() => 0);
      handle.registry.setDiscordWsConnected(true);
      handle.registry.setStorageLeaseHeld(true);

      const res = await fetch(`http://${HOST}:${handle.server.port}/ready`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ready" });
    });

    it("flips back to 503 when the lease is lost", async () => {
      handle = await startServer(() => 0);
      handle.registry.setDiscordWsConnected(true);
      handle.registry.setStorageLeaseHeld(true);
      expect((await fetch(`http://${HOST}:${handle.server.port}/ready`)).status).toBe(200);

      handle.registry.setStorageLeaseHeld(false);
      const res = await fetch(`http://${HOST}:${handle.server.port}/ready`);
      expect(res.status).toBe(503);
    });
  });

  describe("GET /metrics", () => {
    it("returns 200 with Prometheus text content type and the required metric families", async () => {
      handle = await startServer(() => 100);
      handle.registry.setDiscordWsConnected(true);
      handle.registry.setTimekeeperActiveSessions(1);
      handle.registry.recordCommandInvocation("ping", "ok");
      handle.registry.recordCommandInvocation("ping", "error");

      const res = await fetch(`http://${HOST}:${handle.server.port}/metrics`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);

      const body = await res.text();
      expect(body).toMatch(/# HELP bot_uptime_seconds /);
      expect(body).toMatch(/# TYPE bot_uptime_seconds gauge/);
      expect(body).toMatch(/^bot_uptime_seconds 100$/m);

      expect(body).toMatch(/# HELP bot_discord_ws_connected /);
      expect(body).toMatch(/^bot_discord_ws_connected 1$/m);

      expect(body).toMatch(/# HELP bot_storage_lease_held /);
      expect(body).toMatch(/^bot_storage_lease_held 0$/m);

      expect(body).toMatch(/# HELP bot_timekeeper_active_sessions /);
      expect(body).toMatch(/^bot_timekeeper_active_sessions 1$/m);

      expect(body).toMatch(/# HELP bot_command_invocations_total /);
      expect(body).toMatch(/# TYPE bot_command_invocations_total counter/);
      expect(body).toMatch(/^bot_command_invocations_total\{command="ping",status="ok"\} 1$/m);
      expect(body).toMatch(/^bot_command_invocations_total\{command="ping",status="error"\} 1$/m);
    });

    it("emits discord_ws_connected as 0 when disconnected", async () => {
      handle = await startServer(() => 0);

      const body = await fetch(`http://${HOST}:${handle.server.port}/metrics`).then((r) =>
        r.text(),
      );
      expect(body).toMatch(/^bot_discord_ws_connected 0$/m);
    });

    it("never leaks the Discord token into /metrics output (regression guard)", async () => {
      process.env.DISCORD_TOKEN = FAKE_TOKEN;
      handle = await startServer(() => 0);
      handle.registry.recordCommandInvocation("safe-command", "ok");

      const body = await fetch(`http://${HOST}:${handle.server.port}/metrics`).then((r) =>
        r.text(),
      );
      expect(body).not.toContain(FAKE_TOKEN);
      // Also avoid leaking the env var name itself.
      expect(body).not.toContain("DISCORD_TOKEN");
      // Generic pattern that catches base64-ish token fragments too.
      expect(body).not.toMatch(/[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}/);
    });

    it("never leaks the Discord token into /health output (regression guard)", async () => {
      process.env.DISCORD_TOKEN = FAKE_TOKEN;
      handle = await startServer(() => 0);

      const body = await fetch(`http://${HOST}:${handle.server.port}/health`).then((r) => r.json());
      const rendered = JSON.stringify(body);
      expect(rendered).not.toContain(FAKE_TOKEN);
      expect(rendered).not.toContain("DISCORD_TOKEN");
    });
  });

  describe("error paths", () => {
    it("returns 404 with JSON error for unknown paths", async () => {
      handle = await startServer();

      const res = await fetch(`http://${HOST}:${handle.server.port}/unknown`);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body).toEqual({ error: "not_found" });
    });

    it("returns 405 with Allow header for non-GET/HEAD methods on /health", async () => {
      handle = await startServer();

      const res = await fetch(`http://${HOST}:${handle.server.port}/health`, { method: "POST" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    });

    it("returns 405 for non-GET/HEAD methods on /metrics", async () => {
      handle = await startServer();

      const res = await fetch(`http://${HOST}:${handle.server.port}/metrics`, { method: "PUT" });
      expect(res.status).toBe(405);
    });

    it("rejects bind to a port that is already in use", async () => {
      // Bind a first server on an ephemeral port, then try to bind a
      // second one on the same port — the second one must reject.
      handle = await startServer();
      const takenPort = handle.server.port;

      await expect(
        createHealthMetricsServer({
          host: HOST,
          port: takenPort,
          registry: new MetricsRegistry(),
        }),
      ).rejects.toThrow();
    });
  });

  describe("HEAD requests", () => {
    it("returns 200 with empty body on HEAD /health", async () => {
      handle = await startServer(() => 5);
      handle.registry.setDiscordWsConnected(true);

      const res = await fetch(`http://${HOST}:${handle.server.port}/health`, { method: "HEAD" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.text()).toBe("");
    });

    it("returns 200 with empty body on HEAD /metrics", async () => {
      handle = await startServer(() => 5);

      const res = await fetch(`http://${HOST}:${handle.server.port}/metrics`, { method: "HEAD" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await res.text()).toBe("");
    });
  });

  describe("query strings", () => {
    it("ignores query strings on /health", async () => {
      handle = await startServer(() => 9);

      const res = await fetch(`http://${HOST}:${handle.server.port}/health?ts=12345`);
      expect(res.status).toBe(200);
    });
  });
});

describe("health-metrics config", () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    // Snapshot the env so we can restore between tests.
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  // Lazy import to keep the describe block self-contained.
  it("defaults to port 8080 on 127.0.0.1 with no PORT or HEALTH_* set", async () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PORT;
    delete env.HEALTH_PORT;
    delete env.HEALTH_HOST;
    delete env.CONTAINER;
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    expect(readHealthMetricsConfig(env)).toEqual({ port: 8080, host: "127.0.0.1" });
  });

  it("honors HEALTH_PORT and HEALTH_HOST overrides", async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HEALTH_PORT: "9090",
      HEALTH_HOST: "0.0.0.0",
    };
    delete env.PORT;
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    expect(readHealthMetricsConfig(env)).toEqual({ port: 9090, host: "0.0.0.0" });
  });

  it("falls back to the platform-assigned PORT when HEALTH_PORT is unset", async () => {
    // Hosting platforms (Altare included) assign the listening port via PORT.
    // Ignoring it left the server on 8080 while the platform probed elsewhere.
    delete process.env.HEALTH_PORT;
    delete process.env.HEALTH_HOST;
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    expect(readHealthMetricsConfig({ ...process.env, PORT: "3000" })).toMatchObject({ port: 3000 });
  });

  it("prefers the platform-assigned PORT over HEALTH_PORT", async () => {
    // App Hosting's proxy dials PORT. A stale HEALTH_PORT must not shadow it,
    // or the app listens where nothing connects and every request is a 502.
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    const env = { ...process.env, PORT: "3000", HEALTH_PORT: "8080" };
    expect(readHealthMetricsConfig(env)).toMatchObject({ port: 3000 });
  });

  it("honors HEALTH_PORT on a bare-metal run with no PORT", async () => {
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    const env: NodeJS.ProcessEnv = { ...process.env, HEALTH_PORT: "9090" };
    delete env.PORT;
    expect(readHealthMetricsConfig(env)).toMatchObject({ port: 9090 });
  });

  it("binds 0.0.0.0 by default when the platform assigns a PORT", async () => {
    // A platform-assigned PORT means an external proxy will connect, so
    // loopback is always wrong — even when no container runtime is involved
    // (Altare starts `node dist/index.js` directly without CONTAINER).
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    expect(readHealthMetricsConfig({ PORT: "8080" })).toMatchObject({ host: "0.0.0.0" });
  });

  it("binds 0.0.0.0 by default inside a container", async () => {
    // A published port is reached through the container interface, never
    // its loopback: binding 127.0.0.1 makes the exposed port unreachable.
    delete process.env.HEALTH_HOST;
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    expect(readHealthMetricsConfig({ ...process.env, CONTAINER: "true" })).toMatchObject({
      host: "0.0.0.0",
    });
    // An explicit value still wins.
    expect(
      readHealthMetricsConfig({ ...process.env, CONTAINER: "true", HEALTH_HOST: "127.0.0.1" }),
    ).toMatchObject({ host: "127.0.0.1" });
  });

  it("keeps loopback as the default outside a container", async () => {
    delete process.env.HEALTH_HOST;
    delete process.env.CONTAINER;
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    expect(readHealthMetricsConfig({ ...process.env })).toMatchObject({ host: "127.0.0.1" });
  });

  it("rejects invalid port values", async () => {
    const { readHealthMetricsConfig } = await import("../../src/features/health-metrics/config.js");
    const bare: NodeJS.ProcessEnv = { ...process.env };
    delete bare.PORT;
    expect(() => readHealthMetricsConfig({ ...bare, HEALTH_PORT: "not-a-number" })).toThrow(
      /Invalid health port/,
    );
    expect(() => readHealthMetricsConfig({ ...bare, HEALTH_PORT: "-1" })).toThrow(
      /Invalid health port/,
    );
    expect(() => readHealthMetricsConfig({ ...bare, HEALTH_PORT: "99999" })).toThrow(
      /Invalid health port/,
    );
    expect(() => readHealthMetricsConfig({ ...process.env, PORT: "nope" })).toThrow(
      /Invalid health port/,
    );
  });
});

describe("container health probes", () => {
  // The image HEALTHCHECK and the compose healthcheck each embed a tiny probe
  // script. A probe that hard-codes 8080 probes a port the app may not be
  // listening on (platforms assign one via PORT), so the container is reported
  // unhealthy while the bot is fine. Pin both to the app's resolution order.
  const probes: Array<[string, string]> = [
    ["Containerfile", "Containerfile"],
    ["compose.yml", "compose.yml"],
  ];

  it.each(probes)("%s resolves the port like the app does", (_label, file) => {
    const text = readFileSync(join(process.cwd(), file), "utf8");
    // PORT first (the platform's contract with its proxy), then HEALTH_PORT,
    // then 8080 — never a bare :8080 literal.
    expect(text).toMatch(/process\.env\.PORT\s*\|\|\s*process\.env\.HEALTH_PORT\s*\|\|\s*'8080'/);
    expect(text).not.toMatch(/127\.0\.0\.1:8080\/health/);
  });
});
