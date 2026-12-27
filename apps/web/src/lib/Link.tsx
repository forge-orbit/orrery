import { Link as AstryxLink, type LinkProps } from "@astryxdesign/core/Link";
import { createLink, defaultParseSearch, Link as RouterLink } from "@tanstack/react-router";
import { createElement, type ComponentProps } from "react";

function ThemedLink(props: LinkProps & { title?: string }) {
  return <AstryxLink as="a" type="inherit" color="accent" {...props} />;
}

export const Link = createLink(ThemedLink);

export function RouterAnchor({
  href,
  to,
  target,
  children,
  ...props
}: ComponentProps<"a"> & { to?: string }) {
  const destination = typeof href === "string" ? href : typeof to === "string" ? to : undefined;
  if (destination !== undefined && destination.startsWith("/") && !destination.startsWith("//")) {
    // Intent preloading treats the entire `to` value as a path, including any query string.
    const { pathname, search, hash } = new URL(destination, "https://orrery.invalid");
    return (
      <RouterLink
        activeOptions={{ exact: true }}
        to={pathname}
        search={defaultParseSearch(search)}
        hash={hash.slice(1)}
        {...(target !== undefined ? { target } : {})}
        {...props}
      >
        {children}
      </RouterLink>
    );
  }
  return createElement("a", { href: destination, target, ...props }, children);
}
