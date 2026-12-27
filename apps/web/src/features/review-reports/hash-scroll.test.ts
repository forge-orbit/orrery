import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollReviewHashTarget } from "./hash-scroll.ts";

function fakeNode() {
  const scrollIntoView = vi.fn<(options?: boolean | ScrollIntoViewOptions) => void>();
  const dataset: Record<string, string> = {};
  const node = {
    dataset,
    isConnected: true,
    scrollIntoView,
  };
  return { node, dataset, scrollIntoView };
}

function stubLocation(pathname: string, hash: string) {
  vi.stubGlobal("window", { location: { pathname, hash } });
}

function stubFrames() {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scrollReviewHashTarget", () => {
  it("ignores nodes when the URL hash names a different anchor", () => {
    stubLocation("/issues/issue-1", "#review-report-other");
    stubFrames();
    const { node, scrollIntoView, dataset } = fakeNode();

    scrollReviewHashTarget(node, "review-report-target");
    scrollReviewHashTarget(null, "review-report-target");

    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(dataset.reviewHashScrolled).toBeUndefined();
  });

  it("scrolls the matching anchor once and dedupes by pathname and hash", () => {
    stubLocation("/issues/issue-1", "#review-report-target");
    stubFrames();
    const { node, scrollIntoView, dataset } = fakeNode();

    scrollReviewHashTarget(node, "review-report-target");
    scrollReviewHashTarget(node, "review-report-target");

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", inline: "nearest" });
    expect(dataset.reviewHashScrolled).toBe("/issues/issue-1#review-report-target");

    stubLocation("/issues/issue-2", "#review-report-target");
    scrollReviewHashTarget(node, "review-report-target");
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(dataset.reviewHashScrolled).toBe("/issues/issue-2#review-report-target");
  });

  it("scrolls synchronously when requestAnimationFrame is unavailable", () => {
    stubLocation("/issues/issue-1", "#review-history");
    vi.stubGlobal("requestAnimationFrame", undefined);
    const { node, scrollIntoView } = fakeNode();

    scrollReviewHashTarget(node, "review-history");

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("skips scrolling if the node disconnected before the frame ran", () => {
    stubLocation("/issues/issue-1", "#review-history");
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      node.isConnected = false;
      callback(0);
      return 1;
    });
    const { node, scrollIntoView } = fakeNode();

    scrollReviewHashTarget(node, "review-history");

    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
