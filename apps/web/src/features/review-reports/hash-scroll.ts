/**
 * Structural anchor target accepted by the scroll helper; real elements and
 * small unit-test fakes both satisfy it without DOM casts.
 */
export interface ScrollableReviewAnchor {
  readonly dataset: DOMStringMap;
  readonly isConnected: boolean;
  focus?(options?: FocusOptions): void;
  scrollIntoView(options?: boolean | ScrollIntoViewOptions): void;
}

/**
 * Scroll an asynchronously rendered review anchor into view when the URL hash
 * targets it. Issue review history loads after route mount, so TanStack
 * Router's initial hash scroll cannot find the report card or history
 * container yet; the ref callback runs when the node finally mounts (#414).
 */
export function scrollReviewHashTarget(node: ScrollableReviewAnchor | null, id: string): void {
  if (node === null || typeof window === "undefined") return;
  if (window.location.hash !== `#${id}`) return;
  const key = `${window.location.pathname}${window.location.hash}`;
  if (node.dataset.reviewHashScrolled === key) return;
  node.dataset.reviewHashScrolled = key;
  const scroll = () => {
    if (node.isConnected && window.location.hash === `#${id}`) {
      node.focus?.({ preventScroll: true });
      node.scrollIntoView({ block: "start", inline: "nearest" });
    }
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(scroll);
  else scroll();
}
