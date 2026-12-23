import { describe, expect, it } from "vitest";

import { readLeaseConfig, readStorageConfig } from "../../src/lib/storage/index.js";

describe("storage configuration", () => {
  it("defaults to the local data directory", () => {
    const config = readStorageConfig({});
    expect(config).toEqual({ backend: "local", root: `${process.cwd()}/data` });
  });

  it("honours DATA_DIR for the local backend", () => {
    const config = readStorageConfig({ DATA_DIR: "/srv/bot-data" });
    expect(config).toEqual({ backend: "local", root: "/srv/bot-data" });
  });

  it("requires bucket and credentials for the u3 backend", () => {
    expect(() => readStorageConfig({ STORAGE_BACKEND: "u3" })).toThrow(/S3_BUCKET/);
    expect(() => readStorageConfig({ STORAGE_BACKEND: "u3", S3_BUCKET: "bucket" })).toThrow(
      /AWS_ACCESS_KEY_ID/,
    );
  });

  it("rejects an unknown backend", () => {
    expect(() => readStorageConfig({ STORAGE_BACKEND: "sqlite" })).toThrow(
      /unknown STORAGE_BACKEND/,
    );
  });

  it("defaults the lease backend to the data backend", () => {
    const config = readLeaseConfig({ STORAGE_BACKEND: "local", DATA_DIR: "/srv/bot-data" });
    expect(config).toEqual({ backend: "local", root: "/srv/bot-data" });
  });

  it("can put the lease in a shared bucket while the data stays local", () => {
    // The cutover case: the old host keeps writing to its local disk but
    // takes the lease in the bucket the new deployment uses.
    const config = readLeaseConfig({
      AWS_ACCESS_KEY_ID: "AKTEST",
      AWS_SECRET_ACCESS_KEY: "secret",
      DATA_DIR: "/srv/bot-data",
      LEASE_STORAGE_BACKEND: "u3",
      S3_BUCKET: "ido-bata-bot",
      STORAGE_BACKEND: "local",
    });
    expect(config.backend).toBe("u3");
    expect(config.backend === "u3" ? config.bucket : "").toBe("ido-bata-bot");
    // The data backend is untouched.
    expect(readStorageConfig({ DATA_DIR: "/srv/bot-data" }).backend).toBe("local");
  });

  it("requires a url for the valkey backend", () => {
    expect(() => readStorageConfig({ STORAGE_BACKEND: "valkey" })).toThrow(/VALKEY_URL/);
    expect(readStorageConfig({ REDIS_URL: "redis://localhost:6379" })).toEqual({
      backend: "local",
      root: `${process.cwd()}/data`,
    });
    expect(
      readStorageConfig({ STORAGE_BACKEND: "valkey", VALKEY_URL: "rediss://cache:25041" }),
    ).toEqual({ backend: "valkey", prefix: undefined, url: "rediss://cache:25041" });
  });

  it("puts the lease on valkey while the data stays on u3", () => {
    // U3 ignores S3 conditional writes, so the lease cannot live there;
    // the data backend stays u3 and only the lease moves to valkey.
    const lease = readLeaseConfig({
      LEASE_STORAGE_BACKEND: "valkey",
      REDIS_URL: "rediss://cache:25041",
      S3_BUCKET: "ido-bata-bot",
      STORAGE_BACKEND: "u3",
    });
    expect(lease).toEqual({ backend: "valkey", prefix: undefined, url: "rediss://cache:25041" });
    const data = readStorageConfig({
      AWS_ACCESS_KEY_ID: "AK",
      AWS_SECRET_ACCESS_KEY: "sk",
      S3_BUCKET: "b",
      STORAGE_BACKEND: "u3",
    });
    expect(data.backend).toBe("u3");
  });

  it("resolves valkey TLS options: CA inline/file, insecure opt-out, lease override", () => {
    const pem = "-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----\\n";
    expect(
      readStorageConfig({
        STORAGE_BACKEND: "valkey",
        VALKEY_URL: "rediss://h:1",
        VALKEY_TLS_CA: pem,
      }),
    ).toMatchObject({ tlsCa: pem.replace(/\\n/g, "\n") });
    expect(
      readStorageConfig({
        REDIS_TLS_INSECURE: "true",
        STORAGE_BACKEND: "valkey",
        VALKEY_URL: "rediss://h:1",
      }),
    ).toMatchObject({ tlsInsecure: true });
    // No CA and no opt-out: verification stays on (fail closed).
    const plain = readStorageConfig({ STORAGE_BACKEND: "valkey", VALKEY_URL: "rediss://h:1" });
    expect(plain.backend).toBe("valkey");
    if (plain.backend === "valkey") {
      expect(plain.tlsCa).toBeUndefined();
      expect(plain.tlsInsecure).toBeUndefined();
    }
    // Lease-scoped TLS vars win over the shared ones.
    const lease = readLeaseConfig({
      LEASE_STORAGE_BACKEND: "valkey",
      LEASE_VALKEY_TLS_INSECURE: "true",
      REDIS_URL: "rediss://h:1",
      VALKEY_TLS_INSECURE: "false",
    });
    expect(lease).toMatchObject({ tlsInsecure: true });
  });

  it("prefers the lease-specific valkey url and prefix", () => {
    const config = readLeaseConfig({
      LEASE_STORAGE_BACKEND: "valkey",
      LEASE_VALKEY_PREFIX: "lease:",
      LEASE_VALKEY_URL: "redis://lease:6379",
      REDIS_URL: "redis://shared:6379",
    });
    expect(config).toEqual({
      backend: "valkey",
      prefix: "lease:",
      url: "redis://lease:6379",
    });
  });

  it("uses the lease-specific bucket and credentials when they differ", () => {
    const config = readLeaseConfig({
      AWS_ACCESS_KEY_ID: "AKDATA",
      AWS_SECRET_ACCESS_KEY: "data-secret",
      LEASE_AWS_ACCESS_KEY_ID: "AKLEASE",
      LEASE_AWS_SECRET_ACCESS_KEY: "lease-secret",
      LEASE_S3_BUCKET: "lease-bucket",
      LEASE_STORAGE_BACKEND: "u3",
      S3_BUCKET: "data-bucket",
      STORAGE_BACKEND: "u3",
    });
    expect(config.backend === "u3" ? config.bucket : "").toBe("lease-bucket");
    expect(config.backend === "u3" ? config.accessKeyId : "").toBe("AKLEASE");
    expect(config.backend === "u3" ? config.secretAccessKey : "").toBe("lease-secret");
  });
});
