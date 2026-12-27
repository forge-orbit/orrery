import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { directionBTheme } from "./direction-b/directionBTheme.ts";
import { orreryTheme } from "./orrery/orreryTheme.ts";

const webRoot = fileURLToPath(new URL("../..", import.meta.url));

function definedCustomProperties(css: string): Set<string> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const defs = new Set<string>();
  for (const match of withoutComments.matchAll(/(--[a-z0-9-]+)\s*:/g)) {
    const name = match[1];
    if (name) defs.add(name);
  }
  return defs;
}

type TokenValue = string | readonly [string, string];

function localTokensOf(theme: { localTokens?: Record<string, TokenValue> }) {
  return theme.localTokens ?? {};
}

function colorAt(tokens: Record<string, TokenValue>, name: string, modeIndex: 0 | 1): string {
  const value = tokens[name];
  if (!value) throw new Error(`Missing local token ${name}`);
  if (typeof value !== "string") return value[modeIndex];
  const pairMatch = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/.exec(value.trim());
  const selected = pairMatch ? pairMatch[modeIndex + 1] : value;
  if (!selected) throw new Error(`Malformed light-dark() value for ${name}: ${value}`);
  return selected;
}

function linearize(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  const digits = match?.[1];
  if (!digits) throw new Error(`Expected 6-digit hex color, got ${hex}`);
  const value = Number.parseInt(digits, 16);
  return (
    0.2126 * linearize((value >> 16) & 0xff) +
    0.7152 * linearize((value >> 8) & 0xff) +
    0.0722 * linearize(value & 0xff)
  );
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const [light, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (light + 0.05) / (dark + 0.05);
}

/** Extracts each `light-dark(...)` call respecting nested parentheses. */
function lightDarkCalls(value: string): string[] {
  const calls: string[] = [];
  const needle = "light-dark(";
  let start = value.indexOf(needle);
  while (start !== -1) {
    let depth = 0;
    let end = start + needle.length;
    for (; end < value.length; end++) {
      if (value[end] === "(") depth++;
      if (value[end] === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    calls.push(value.slice(start + needle.length, end));
    start = value.indexOf(needle, end + 1);
  }
  return calls;
}

function topLevelCommaCount(text: string): number {
  let depth = 0;
  let commas = 0;
  for (const char of text) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) commas++;
  }
  return commas;
}

const themes = [
  { name: "orrery", theme: orreryTheme },
  { name: "direction-b", theme: directionBTheme },
] as const;

describe("Theme parity and contrast", () => {
  it("keeps exact localTokens key parity between orrery and direction-b", () => {
    const orreryKeys = Object.keys(localTokensOf(orreryTheme)).toSorted();
    const directionBKeys = Object.keys(localTokensOf(directionBTheme)).toSorted();
    expect(directionBKeys).toEqual(orreryKeys);
  });

  it("defines every spacing, radius, shadow, and orrery token referenced in orrery.css", () => {
    const appCss = readFileSync(`${webRoot}/src/orrery.css`, "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const astryxDefs = definedCustomProperties(
      readFileSync(`${webRoot}/node_modules/@astryxdesign/core/dist/astryx.css`, "utf8"),
    );
    const appDefs = definedCustomProperties(appCss);
    const themeCssFiles = [
      ["direction-b", `${webRoot}/src/themes/direction-b/direction-b.css`],
      ["orrery", `${webRoot}/src/themes/orrery/orrery.css`],
    ] as const;

    const checkedRefs = new Set<string>();
    for (const match of appCss.matchAll(
      /var\(\s*(--(?:spacing|radius|shadow|orrery)-[a-z0-9-]+)/g,
    )) {
      const name = match[1];
      if (name) checkedRefs.add(name);
    }
    expect(checkedRefs.size).toBeGreaterThan(0);

    for (const [themeName, cssPath] of themeCssFiles) {
      const available = new Set([
        ...astryxDefs,
        ...appDefs,
        ...definedCustomProperties(readFileSync(cssPath, "utf8")),
      ]);
      const missing = [...checkedRefs].filter((name) => !available.has(name)).toSorted();
      expect(missing, `undefined tokens in orrery.css under ${themeName}`).toEqual([]);
    }
  });

  it("uses valid two-argument light-dark() color pairs inside shadow tokens", () => {
    for (const { name, theme } of themes) {
      const tokens = localTokensOf(theme);
      for (const shadowKey of [
        "--orrery-shadow-card",
        "--orrery-shadow-sheet",
        "--orrery-shadow-overlay",
      ]) {
        const raw = tokens[shadowKey];
        if (typeof raw !== "string") {
          throw new Error(`Expected ${name} ${shadowKey} to be a string`);
        }
        const calls = lightDarkCalls(raw);
        expect(calls.length, `${name} ${shadowKey} light-dark() calls`).toBeGreaterThan(0);
        for (const args of calls) {
          expect(topLevelCommaCount(args), `${name} ${shadowKey} light-dark(${args})`).toBe(1);
        }
      }
    }
  });

  for (const { name, theme } of themes) {
    describe(`${name} WCAG AA contrast`, () => {
      const tokens = localTokensOf(theme);
      const modes = [
        [0, "light"],
        [1, "dark"],
      ] as const;

      for (const [modeIndex, mode] of modes) {
        it(`passes text (>= 4.5:1) and control/focus (>= 3.0:1) contrast in ${mode} mode`, () => {
          const text = colorAt(tokens, "--orrery-text", modeIndex);
          const muted = colorAt(tokens, "--orrery-muted", modeIndex);
          const canvas = colorAt(tokens, "--orrery-canvas", modeIndex);
          const surface = colorAt(tokens, "--orrery-surface", modeIndex);
          const recessed = colorAt(tokens, "--orrery-recessed", modeIndex);
          const sidebar = colorAt(tokens, "--orrery-sidebar", modeIndex);
          const accent = colorAt(tokens, "--orrery-accent", modeIndex);
          const accentHover = colorAt(tokens, "--orrery-accent-hover", modeIndex);
          const onAccent = colorAt(tokens, "--orrery-on-accent", modeIndex);
          const agent = colorAt(tokens, "--orrery-agent", modeIndex);
          const agentFill = colorAt(tokens, "--orrery-agent-fill", modeIndex);
          const attentionText = colorAt(tokens, "--orrery-attention-text", modeIndex);
          const attentionFill = colorAt(tokens, "--orrery-attention-fill", modeIndex);
          const error = colorAt(tokens, "--orrery-error", modeIndex);
          const errorFill = colorAt(tokens, "--orrery-error-fill", modeIndex);
          const success = colorAt(tokens, "--orrery-success", modeIndex);
          const successFill = colorAt(tokens, "--orrery-success-fill", modeIndex);
          const controlBorder = colorAt(tokens, "--orrery-control-border", modeIndex);
          const cream = colorAt(tokens, "--orrery-cream", modeIndex);
          const ink = colorAt(tokens, "--orrery-ink", modeIndex);

          const textPairs: [string, string, string][] = [
            ["text on canvas", text, canvas],
            ["text on surface", text, surface],
            ["text on recessed", text, recessed],
            ["text on sidebar", text, sidebar],
            ["muted on canvas", muted, canvas],
            ["muted on surface", muted, surface],
            ["muted on recessed", muted, recessed],
            ["muted on sidebar", muted, sidebar],
            ["accent on canvas", accent, canvas],
            ["accent hover on canvas", accentHover, canvas],
            ["on-accent on accent", onAccent, accent],
            ["on-accent on accent hover", onAccent, accentHover],
            ["agent on canvas", agent, canvas],
            ["agent on sidebar", agent, sidebar],
            ["agent on agent-fill", agent, agentFill],
            ["attention-text on canvas", attentionText, canvas],
            ["attention-text on attention-fill", attentionText, attentionFill],
            ["error on canvas", error, canvas],
            ["error on error-fill", error, errorFill],
            ["success on canvas", success, canvas],
            ["success on success-fill", success, successFill],
            ["cream on ink (access cover)", cream, ink],
          ];

          for (const [label, fg, bg] of textPairs) {
            expect(contrastRatio(fg, bg), `${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(4.5);
          }

          const uiPairs: [string, string, string][] = [
            ["control-border on canvas", controlBorder, canvas],
            ["control-border on surface", controlBorder, surface],
            ["control-border on recessed", controlBorder, recessed],
            ["focus outline (accent) on canvas", accent, canvas],
            ["focus outline (accent) on surface", accent, surface],
            ["focus outline (accent) on recessed", accent, recessed],
          ];

          for (const [label, fg, bg] of uiPairs) {
            expect(contrastRatio(fg, bg), `${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(3.0);
          }
        });
      }
    });
  }
});
