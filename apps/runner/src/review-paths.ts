import { isAbsolute, relative, sep } from "node:path";

/**
 * The path-containment guard shared by review target resolution, the pinned
 * export and the confinement plan. One implementation, so a symlink or `..`
 * rule cannot drift between the component that writes trees and the component
 * that decides what the sandbox may see.
 */
export function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
