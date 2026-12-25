import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getPrefersDarkSnapshot,
  subscribePrefersDark,
  useResolvedAppearance,
} from "./appearance.tsx";

function createFakeMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();

  const media = {
    media: "(prefers-color-scheme: dark)",
    get matches() {
      return matches;
    },
    addEventListener(type: string, listener: () => void) {
      if (type === "change") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "change") listeners.delete(listener);
    },
  };

  return {
    matchMedia: vi.fn<(query: string) => typeof media>((query) => {
      expect(query).toBe("(prefers-color-scheme: dark)");
      return media;
    }),
    listenerCount: () => listeners.size,
    setMatches(next: boolean) {
      matches = next;
      for (const listener of listeners) listener();
    },
  };
}

function Probe() {
  return useResolvedAppearance();
}

describe("appearance preference store", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("subscribes to prefers-color-scheme change events and unsubscribes cleanly", () => {
    const fake = createFakeMatchMedia(false);
    vi.stubGlobal("window", { matchMedia: fake.matchMedia });

    const onChange = vi.fn<() => void>();
    const unsubscribe = subscribePrefersDark(onChange);

    expect(getPrefersDarkSnapshot()).toBe(false);
    expect(fake.listenerCount()).toBe(1);

    fake.setMatches(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(getPrefersDarkSnapshot()).toBe(true);

    unsubscribe();
    expect(fake.listenerCount()).toBe(0);

    fake.setMatches(false);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("falls back safely when window or matchMedia is unavailable", () => {
    vi.stubGlobal("window", undefined);
    expect(getPrefersDarkSnapshot()).toBe(false);
    expect(() => subscribePrefersDark(() => {})()).not.toThrow();
    expect(renderToStaticMarkup(<Probe />)).toBe("light");
  });
});
