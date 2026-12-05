import { afterEach, describe, expect, it, vi } from "vitest";

async function loadConfig(environment: "development" | "production" | "test") {
  vi.stubEnv("NODE_ENV", environment);
  vi.resetModules();
  return (await import("../next.config")).default;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("remote development tunnel origins", () => {
  it("allows the supported tunnels for dev assets and Server Actions in development", async () => {
    const config = await loadConfig("development");
    const expected = ["*.ngrok-free.app", "*.trycloudflare.com"];
    expect(config.allowedDevOrigins).toEqual(expected);
    expect(config.experimental?.serverActions?.allowedOrigins).toEqual(expected);
  });

  it.each(["production", "test"] as const)(
    "does not add tunnel origins to either allowlist in %s",
    async (environment) => {
      const config = await loadConfig(environment);
      expect(config.allowedDevOrigins).toBeUndefined();
      expect(config.experimental?.serverActions?.allowedOrigins).toBeUndefined();
    },
  );
});
