import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunnerPaths } from "./paths.ts";

describe("runner XDG directory resolution (ADR-0014)", () => {
  const home = "/fake/home";

  it("defaults uniformly to XDG locations under the home directory", () => {
    const paths = resolveRunnerPaths({}, home);
    expect(paths).toEqual({
      configDir: join(home, ".config", "orrery"),
      dataDir: join(home, ".local", "share", "orrery"),
      stateDir: join(home, ".local", "state", "orrery"),
      cacheDir: join(home, ".cache", "orrery"),
      legacyDataDir: join(home, ".config", "orrery"),
      legacyStateDir: join(home, ".config", "orrery"),
    });
  });

  it("honors XDG_*_HOME when set and non-empty", () => {
    const paths = resolveRunnerPaths(
      {
        XDG_CONFIG_HOME: "/xdg/cfg",
        XDG_DATA_HOME: "/xdg/data",
        XDG_STATE_HOME: "/xdg/state",
        XDG_CACHE_HOME: "/xdg/cache",
      },
      home,
    );
    expect(paths).toEqual({
      configDir: join("/xdg/cfg", "orrery"),
      dataDir: join("/xdg/data", "orrery"),
      stateDir: join("/xdg/state", "orrery"),
      cacheDir: join("/xdg/cache", "orrery"),
      legacyDataDir: join("/xdg/cfg", "orrery"),
      legacyStateDir: join("/xdg/cfg", "orrery"),
    });
  });

  it("ignores empty-string XDG and ORRERY env vars", () => {
    const paths = resolveRunnerPaths(
      {
        XDG_CONFIG_HOME: "",
        XDG_DATA_HOME: "",
        XDG_STATE_HOME: "",
        XDG_CACHE_HOME: "",
        ORRERY_RUNNER_CONFIG_DIR: "",
        ORRERY_RUNNER_DATA_DIR: "",
        ORRERY_RUNNER_STATE_DIR: "",
        ORRERY_RUNNER_CACHE_DIR: "",
      },
      home,
    );
    expect(paths.configDir).toBe(join(home, ".config", "orrery"));
    expect(paths.dataDir).toBe(join(home, ".local", "share", "orrery"));
    expect(paths.stateDir).toBe(join(home, ".local", "state", "orrery"));
    expect(paths.cacheDir).toBe(join(home, ".cache", "orrery"));
  });

  it("isolates data, state, and cache under ORRERY_RUNNER_CONFIG_DIR even when XDG_*_HOME are set", () => {
    const paths = resolveRunnerPaths(
      {
        ORRERY_RUNNER_CONFIG_DIR: "/sandbox",
        XDG_CONFIG_HOME: "/xdg/cfg",
        XDG_DATA_HOME: "/xdg/data",
        XDG_STATE_HOME: "/xdg/state",
        XDG_CACHE_HOME: "/xdg/cache",
      },
      home,
    );
    expect(paths).toEqual({
      configDir: "/sandbox",
      dataDir: join("/sandbox", "data"),
      stateDir: join("/sandbox", "state"),
      cacheDir: join("/sandbox", "cache"),
      legacyDataDir: "/sandbox",
      legacyStateDir: "/sandbox",
    });
  });

  it("disables legacy fallback when ORRERY_RUNNER_DATA_DIR or ORRERY_RUNNER_STATE_DIR is explicitly set", () => {
    const paths = resolveRunnerPaths(
      {
        ORRERY_RUNNER_DATA_DIR: "/explicit/data",
        ORRERY_RUNNER_STATE_DIR: "/explicit/state",
        ORRERY_RUNNER_CACHE_DIR: "/explicit/cache",
      },
      home,
    );
    expect(paths).toEqual({
      configDir: join(home, ".config", "orrery"),
      dataDir: "/explicit/data",
      stateDir: "/explicit/state",
      cacheDir: "/explicit/cache",
      legacyDataDir: undefined,
      legacyStateDir: undefined,
    });
  });

  it("lets specific ORRERY_RUNNER_*_DIR overrides win over ORRERY_RUNNER_CONFIG_DIR sandbox fallback", () => {
    const paths = resolveRunnerPaths(
      {
        ORRERY_RUNNER_CONFIG_DIR: "/sandbox",
        ORRERY_RUNNER_DATA_DIR: "/custom/data",
        ORRERY_RUNNER_STATE_DIR: "/custom/state",
        ORRERY_RUNNER_CACHE_DIR: "/custom/cache",
      },
      home,
    );
    expect(paths).toEqual({
      configDir: "/sandbox",
      dataDir: "/custom/data",
      stateDir: "/custom/state",
      cacheDir: "/custom/cache",
      legacyDataDir: undefined,
      legacyStateDir: undefined,
    });
  });

  it("omits legacyDataDir and legacyStateDir when resolved directories already equal configDir", () => {
    const paths = resolveRunnerPaths(
      {
        XDG_CONFIG_HOME: "/same",
        XDG_DATA_HOME: "/same",
        XDG_STATE_HOME: "/same",
      },
      home,
    );
    expect(paths.legacyDataDir).toBeUndefined();
    expect(paths.legacyStateDir).toBeUndefined();
  });
});
