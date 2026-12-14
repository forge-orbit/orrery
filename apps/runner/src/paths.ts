import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Resolved XDG Base Directory paths for `orrery-runner` (ADR-0014).
 *
 * - `configDir`: portable user configuration (`harnesses.json`).
 * - `dataDir`: persistent machine-local identity & bindings (`runner-credential.json`, `repos.json`).
 * - `stateDir`: crash-recoverable runtime state (`runs/`, `locks/`).
 * - `cacheDir`: purely regenerable caches (`harness-catalog-*.json`).
 *
 * `legacyDataDir` and `legacyStateDir` point to `configDir` only when the
 * specific `ORRERY_RUNNER_{DATA,STATE}_DIR` override is unset and the resolved
 * directory differs from `configDir`. Explicit overrides never fall back to
 * `~/.config/orrery/`, preventing accidental production credential leakage.
 */
export interface RunnerPaths {
  configDir: string;
  dataDir: string;
  stateDir: string;
  cacheDir: string;
  legacyDataDir: string | undefined;
  legacyStateDir: string | undefined;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value !== undefined && value !== "" ? value : undefined;

const resolveTier = (
  explicitOverride: string | undefined,
  explicitConfig: string | undefined,
  sandboxSubdir: string,
  xdgHome: string | undefined,
  defaultDir: string,
): string => {
  if (explicitOverride !== undefined) return explicitOverride;
  if (explicitConfig !== undefined) return join(explicitConfig, sandboxSubdir);
  if (xdgHome !== undefined) return join(xdgHome, "orrery");
  return defaultDir;
};

/**
 * Pure XDG path resolver uniform across Linux, macOS, and Windows.
 * Accepts an environment map and home directory for deterministic testing.
 */
export function resolveRunnerPaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): RunnerPaths {
  const explicitConfig = nonEmpty(env.ORRERY_RUNNER_CONFIG_DIR);
  const explicitData = nonEmpty(env.ORRERY_RUNNER_DATA_DIR);
  const explicitState = nonEmpty(env.ORRERY_RUNNER_STATE_DIR);
  const explicitCache = nonEmpty(env.ORRERY_RUNNER_CACHE_DIR);

  const xdgConfig = nonEmpty(env.XDG_CONFIG_HOME);
  const xdgData = nonEmpty(env.XDG_DATA_HOME);
  const xdgState = nonEmpty(env.XDG_STATE_HOME);
  const xdgCache = nonEmpty(env.XDG_CACHE_HOME);

  const configDir =
    explicitConfig ??
    (xdgConfig !== undefined ? join(xdgConfig, "orrery") : join(home, ".config", "orrery"));

  const dataDir = resolveTier(
    explicitData,
    explicitConfig,
    "data",
    xdgData,
    join(home, ".local", "share", "orrery"),
  );
  const stateDir = resolveTier(
    explicitState,
    explicitConfig,
    "state",
    xdgState,
    join(home, ".local", "state", "orrery"),
  );
  const cacheDir = resolveTier(
    explicitCache,
    explicitConfig,
    "cache",
    xdgCache,
    join(home, ".cache", "orrery"),
  );

  return {
    configDir,
    dataDir,
    stateDir,
    cacheDir,
    legacyDataDir:
      explicitData === undefined && resolve(configDir) !== resolve(dataDir) ? configDir : undefined,
    legacyStateDir:
      explicitState === undefined && resolve(configDir) !== resolve(stateDir)
        ? configDir
        : undefined,
  };
}

export function configDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolveRunnerPaths(env).configDir;
}

export function dataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolveRunnerPaths(env).dataDir;
}

export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolveRunnerPaths(env).stateDir;
}

export function cacheDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolveRunnerPaths(env).cacheDir;
}
