#!/usr/bin/env node
/**
 * Delegated-review inspection release check (#415).
 *
 * Queries `/healthz` on every serving instance and refuses unless the whole
 * fleet reports the same review release protocol and -- unless
 * `--protocol-only` is given -- has `ORRERY_REVIEW_INSPECTION` enabled on
 * every instance. An older server omits `reviewRelease` (parsed as protocol
 * 0), so a mixed-version fleet is refused before operators open the gate.
 */
export const REVIEW_RELEASE_PROTOCOL_VERSION = 1;
const TIMEOUT_MS = 10_000;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseInstance(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("only http and https URLs are supported");
    }
    return { base: raw.replace(/\/+$/, ""), problem: undefined };
  } catch (error) {
    return { base: raw, problem: `invalid instance URL: ${errorMessage(error)}` };
  }
}

async function inspectInstance(raw, options) {
  const { base, problem: invalid } = parseInstance(raw);
  const baseResult = {
    instance: raw,
    protocolVersion: null,
    inspectionEnabled: false,
    verificationEnabled: false,
    problems: [],
  };
  if (invalid !== undefined) return { ...baseResult, problems: [invalid] };
  try {
    const response = await options.fetchImpl(`${base}/healthz`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) {
      return { ...baseResult, problems: [`healthz answered HTTP ${response.status}`] };
    }
    const body = await response.json();
    const release =
      typeof body === "object" && body !== null ? Reflect.get(body, "reviewRelease") : undefined;
    const protocolVersion =
      typeof release === "object" &&
      release !== null &&
      typeof Reflect.get(release, "protocolVersion") === "number"
        ? Reflect.get(release, "protocolVersion")
        : null;
    const inspectionEnabled =
      typeof release === "object" &&
      release !== null &&
      Reflect.get(release, "inspectionEnabled") === true;
    const verificationEnabled =
      typeof release === "object" &&
      release !== null &&
      Reflect.get(release, "verificationEnabled") === true;
    const problems = [];
    const status =
      typeof body === "object" && body !== null ? Reflect.get(body, "status") : undefined;
    if (status !== "ok") {
      problems.push(`health status is ${JSON.stringify(status ?? null)}, expected "ok"`);
    }
    if (protocolVersion === null) {
      problems.push(
        "mixed-version refusal: review release protocol is missing (an older server is still serving)",
      );
    } else if (protocolVersion !== options.expectedProtocol) {
      problems.push(
        `mixed-version refusal: review release protocol ${protocolVersion}, expected ${options.expectedProtocol}`,
      );
    }
    if (!options.protocolOnly && !inspectionEnabled) {
      problems.push(
        "all-instance gate: review inspection is disabled; set ORRERY_REVIEW_INSPECTION=true on every serving instance",
      );
    }
    if (!options.protocolOnly && options.verification && !verificationEnabled) {
      problems.push(
        "all-instance gate: review verification is disabled; set ORRERY_REVIEW_VERIFICATION=true on every serving instance after its isolation prerequisites are proven",
      );
    }
    return { instance: raw, protocolVersion, inspectionEnabled, verificationEnabled, problems };
  } catch (error) {
    return { ...baseResult, problems: [`unreachable: ${errorMessage(error)}`] };
  }
}

export async function checkReviewRelease({
  instances,
  protocolOnly = false,
  verification = false,
  expectedProtocol = REVIEW_RELEASE_PROTOCOL_VERSION,
  fetchImpl = fetch,
  timeoutMs = TIMEOUT_MS,
}) {
  if (instances.length === 0) {
    return {
      ok: false,
      results: [],
      problems: ["at least one --instance URL is required"],
    };
  }
  const options = { protocolOnly, verification, expectedProtocol, fetchImpl, timeoutMs };
  const results = await Promise.all(
    instances.map((instance) => inspectInstance(instance, options)),
  );
  const problems = results.flatMap((result) =>
    result.problems.map((problem) => `${result.instance}: ${problem}`),
  );
  return { ok: problems.length === 0, results, problems };
}

function parseArgs(argv) {
  const instances = [];
  let protocolOnly = false;
  let verification = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--protocol-only") {
      protocolOnly = true;
      continue;
    }
    if (arg === "--verification") {
      verification = true;
      continue;
    }
    if (arg === "--instance") {
      const value = argv[index + 1];
      if (value === undefined || value === "") {
        throw new Error("--instance requires a URL");
      }
      instances.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--instance=")) {
      const value = arg.slice("--instance=".length);
      if (value === "") throw new Error("--instance requires a URL");
      instances.push(value);
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { instances, protocolOnly, verification };
}

if (import.meta.main) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${errorMessage(error)}`);
    console.error(
      "Usage: node scripts/check-review-release.mjs --instance <url> [--instance <url> ...] [--protocol-only] [--verification]",
    );
    process.exit(1);
  }
  const result = await checkReviewRelease(args);
  for (const entry of result.results) {
    const version = entry.protocolVersion === null ? "unknown" : String(entry.protocolVersion);
    console.log(
      `${entry.instance}: protocol=${version} inspectionEnabled=${String(entry.inspectionEnabled)} verificationEnabled=${String(entry.verificationEnabled)}`,
    );
  }
  if (!result.ok) {
    for (const problem of result.problems) console.error(`error: ${problem}`);
    process.exit(1);
  }
  console.log(
    `Review release check passed for ${result.results.length} serving instance(s)${args.verification ? " including verification gate" : ""}.`,
  );
}
