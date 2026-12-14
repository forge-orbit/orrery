import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { credentialPath, readCredential, saveCredential } from "./credential.ts";

const dirs: string[] = [];
const ENV_KEYS = [
  "ORRERY_RUNNER_CONFIG_DIR",
  "ORRERY_RUNNER_DATA_DIR",
  "ORRERY_RUNNER_STATE_DIR",
  "ORRERY_RUNNER_CACHE_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const clearEnv = (): void => {
  for (const key of ENV_KEYS) delete process.env[key];
};

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orrery-cred-"));
  dirs.push(dir);
  return dir;
}

const sample = (server = "http://127.0.0.1:8080") => ({
  server,
  hostId: "host-1",
  credential: "orr_rh_secret",
  displayName: "laptop",
  platform: "linux-x64",
});

describe("runner host credential XDG storage & migration (ADR-0014)", () => {
  it("writes credentials atomically to XDG_DATA_HOME/orrery with 0700/0600 permissions", async () => {
    clearEnv();
    const root = await makeDir();
    process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
    process.env.XDG_DATA_HOME = join(root, "xdg-data");

    const saved = await saveCredential(sample());
    const expected = join(root, "xdg-data", "orrery", "runner-credential.json");
    expect(saved).toBe(expected);
    expect(credentialPath()).toBe(expected);
    expect((await stat(join(root, "xdg-data", "orrery"))).mode & 0o777).toBe(0o700);
    expect((await stat(saved)).mode & 0o777).toBe(0o600);
    expect(await readCredential()).toEqual(sample());
  });

  it("transparently reads legacy configDir credentials and cleans up the legacy copy on save", async () => {
    clearEnv();
    const root = await makeDir();
    process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
    process.env.XDG_DATA_HOME = join(root, "xdg-data");

    const legacyDir = join(root, "xdg-config", "orrery");
    const legacyFile = join(legacyDir, "runner-credential.json");
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(legacyFile, JSON.stringify(sample("http://127.0.0.1:8080/")), { mode: 0o600 });

    // Reads transparently from legacy configDir when dataDir has no credential yet.
    const loaded = await readCredential();
    expect(loaded).toEqual(sample("http://127.0.0.1:8080"));

    // Next save writes to dataDir and removes the superseded legacy copy.
    const saved = await saveCredential(sample("https://new.orrery.test"));
    expect(saved).toBe(join(root, "xdg-data", "orrery", "runner-credential.json"));
    expect(existsSync(legacyFile)).toBe(false);
    expect(await readCredential()).toEqual(sample("https://new.orrery.test"));
  });

  it("never falls back to legacy configDir when ORRERY_RUNNER_DATA_DIR is explicitly set", async () => {
    clearEnv();
    const root = await makeDir();
    process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
    process.env.ORRERY_RUNNER_DATA_DIR = join(root, "isolated-data");

    const legacyDir = join(root, "xdg-config", "orrery");
    const legacyFile = join(legacyDir, "runner-credential.json");
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(legacyFile, JSON.stringify(sample("https://prod.orrery.test")), {
      mode: 0o600,
    });

    await expect(readCredential()).rejects.toThrow(/No Runner host credential/);

    // Writing to explicit ORRERY_RUNNER_DATA_DIR never deletes the legacy file in configDir.
    await saveCredential(sample("http://127.0.0.1:8080"));
    expect(existsSync(legacyFile)).toBe(true);
    expect(JSON.parse(await readFile(legacyFile, "utf8"))).toMatchObject({
      server: "https://prod.orrery.test",
    });
  });

  it("fails fast on a malformed dataDir credential instead of silently falling back to legacy", async () => {
    clearEnv();
    const root = await makeDir();
    process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
    process.env.XDG_DATA_HOME = join(root, "xdg-data");

    const legacyDir = join(root, "xdg-config", "orrery");
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyDir, "runner-credential.json"), JSON.stringify(sample()));

    const dataDir = join(root, "xdg-data", "orrery");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, "runner-credential.json"), "{corrupt");

    await expect(readCredential()).rejects.toThrow(/malformed/i);
  });

  it("never unlinks the newly written credential when XDG_DATA_HOME symlinks to XDG_CONFIG_HOME", async () => {
    clearEnv();
    const root = await makeDir();
    const sharedXdg = join(root, "xdg-shared");
    const symlinkedData = join(root, "xdg-data-link");
    await mkdir(sharedXdg, { recursive: true, mode: 0o700 });
    await symlink(sharedXdg, symlinkedData);
    process.env.XDG_CONFIG_HOME = sharedXdg;
    process.env.XDG_DATA_HOME = symlinkedData;

    const saved = await saveCredential(sample("https://alias.orrery.test"));
    expect(existsSync(saved)).toBe(true);
    expect(await readCredential()).toEqual(sample("https://alias.orrery.test"));
  });
});
