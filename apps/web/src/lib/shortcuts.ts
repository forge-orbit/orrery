import { type Hotkey, useHotkeys } from "@astryxdesign/core/hooks";

/** Browser and OS chords that app-level shortcuts must never intercept. */
export const RESERVED_BROWSER_CHORDS = new Set([
  "mod+t",
  "mod+w",
  "mod+r",
  "mod+l",
  "mod+c",
  "mod+v",
  "mod+x",
  "mod+z",
]);

const EDITABLE_ROLES = new Set(["textbox", "searchbox", "combobox"]);
const OVERLAY_LAYER_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

export interface AppShortcut extends Hotkey {
  /** Whether a single-key shortcut may fire while a dialog, menu, or listbox is open. */
  allowInOverlays?: boolean;
}

export interface ShortcutEntry {
  /** Astryx `Kbd` / hotkey chord string (for example `"mod+k"` or `"?"`). */
  keys: readonly string[];
  /** Human-readable action description shown in the shortcut help dialog. */
  description: string;
}

export interface ShortcutGroup {
  heading: string;
  entries: readonly ShortcutEntry[];
}

export const APP_SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    heading: "Global",
    entries: [
      { keys: ["mod+k"], description: "Search or jump to workspace items" },
      { keys: ["c"], description: "Create an issue in the current or first writable project" },
      { keys: ["?"], description: "Open keyboard shortcuts" },
      { keys: ["escape"], description: "Close the active dialog, drawer, or menu" },
    ],
  },
  {
    heading: "Inbox and review queue",
    entries: [{ keys: ["j", "k"], description: "Next or previous item" }],
  },
  {
    heading: "Command palette",
    entries: [
      { keys: ["up", "down"], description: "Move through results" },
      { keys: ["enter"], description: "Open the highlighted result" },
      { keys: ["escape"], description: "Close the palette" },
    ],
  },
];

function parseChord(keys: string): { mods: Set<string>; key: string } {
  const parts = keys
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return { mods: new Set(), key: "" };
  const key = parts[parts.length - 1] ?? "";
  const mods = new Set(parts.slice(0, -1));
  return { mods, key };
}

/** Normalize a shortcut string so `cmd`/`ctrl`/`meta` checks match reserved browser chords. */
function normalizeChordForReservedCheck(keys: string): string {
  const { mods, key } = parseChord(keys);
  if (key === "") return "";
  const hasPrimaryMod = mods.has("mod") || mods.has("ctrl") || mods.has("meta") || mods.has("cmd");
  const normalizedMods: string[] = [];
  if (hasPrimaryMod) normalizedMods.push("mod");
  if (mods.has("alt")) normalizedMods.push("alt");
  if (mods.has("shift")) normalizedMods.push("shift");
  normalizedMods.push(key);
  return normalizedMods.join("+");
}

/** Returns true when `keys` collides with a reserved browser or OS chord. */
export function isReservedBrowserChord(keys: string): boolean {
  const normalized = normalizeChordForReservedCheck(keys);
  if (RESERVED_BROWSER_CHORDS.has(normalized)) return true;
  // Also reject Shift variants of Undo/Redo (`mod+shift+z`) and hard reload (`mod+shift+r`).
  if (normalized === "mod+shift+z" || normalized === "mod+shift+r") return true;
  return false;
}

/** True when a shortcut relies only on the key (plus optional Shift), without Mod/Ctrl/Meta/Alt. */
export function isSingleKeyShortcut(keys: string): boolean {
  const { mods, key } = parseChord(keys);
  if (key === "" || key === "escape") return false;
  return (
    !mods.has("mod") &&
    !mods.has("ctrl") &&
    !mods.has("meta") &&
    !mods.has("cmd") &&
    !mods.has("alt")
  );
}

/** True when a keyboard event belongs to an active IME composition session. */
export function isImeEvent(event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** Minimal target shape needed for editable-control checks (testable without DOM globals). */
export interface EditableTargetLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

/** Minimal query root shape needed to detect open overlay layers. */
export interface OverlayQueryRoot {
  querySelectorAll: (selector: string) => ArrayLike<unknown>;
}

/**
 * True when the event target is an editable control where character shortcuts
 * (such as `?`, `j`, `k`, `a`, `s`) must not fire.
 */
export function isEditableTarget(target: EventTarget | EditableTargetLike | null): boolean {
  if (target === null || typeof target !== "object") return false;
  const isContentEditable: unknown = Reflect.get(target, "isContentEditable");
  if (isContentEditable === true) return true;
  const tagName: unknown = Reflect.get(target, "tagName");
  const tag = typeof tagName === "string" ? tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const getAttribute: unknown = Reflect.get(target, "getAttribute");
  if (typeof getAttribute === "function") {
    const role: unknown = Reflect.apply(getAttribute, target, ["role"]);
    if (typeof role === "string" && EDITABLE_ROLES.has(role.toLowerCase())) return true;
    const contentEditable: unknown = Reflect.apply(getAttribute, target, ["contenteditable"]);
    if (contentEditable === "" || contentEditable === "true") return true;
  }
  const closest: unknown = Reflect.get(target, "closest");
  if (typeof closest === "function") {
    const editableAncestor: unknown = Reflect.apply(closest, target, [
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="searchbox"], [role="combobox"]',
    ]);
    if (editableAncestor !== null && editableAncestor !== undefined) return true;
  }
  return false;
}

function isOverlayElementOpen(element: unknown): boolean {
  if (element === null || typeof element !== "object") return false;
  const tagName: unknown = Reflect.get(element, "tagName");
  const hasAttribute: unknown = Reflect.get(element, "hasAttribute");
  const getAttribute: unknown = Reflect.get(element, "getAttribute");
  const closest: unknown = Reflect.get(element, "closest");

  if (typeof tagName === "string" && tagName.toUpperCase() === "DIALOG") {
    const isOpen =
      typeof hasAttribute === "function"
        ? Reflect.apply(hasAttribute, element, ["open"]) === true
        : Reflect.get(element, "open") === true;
    if (!isOpen) return false;
  }

  if (typeof hasAttribute === "function" && Reflect.apply(hasAttribute, element, ["hidden"])) {
    return false;
  }

  if (typeof getAttribute === "function") {
    const ariaHidden: unknown = Reflect.apply(getAttribute, element, ["aria-hidden"]);
    if (ariaHidden === "true") return false;
    const dataState: unknown = Reflect.apply(getAttribute, element, ["data-state"]);
    if (dataState === "closed") return false;
  }

  if (typeof closest === "function") {
    const hiddenAncestor: unknown = Reflect.apply(closest, element, [
      'dialog:not([open]), [hidden], [aria-hidden="true"], [inert]',
    ]);
    if (hiddenAncestor !== null && hiddenAncestor !== undefined) return false;
    try {
      const closedPopover: unknown = Reflect.apply(closest, element, [
        "[popover]:not(:popover-open)",
      ]);
      if (closedPopover !== null && closedPopover !== undefined) return false;
    } catch {
      // Ignore selector errors in environments without Popover API pseudo-classes.
    }
  }

  if (typeof Element !== "undefined" && element instanceof Element) {
    // Astryx DropdownMenu keeps its inner role="menu" mounted with display:flex
    // inside a hidden/unopened wrapper or popover. Prefer checkVisibility() when
    // available so ancestor display:none / closed popovers are ignored accurately.
    const checkVisibility: unknown = Reflect.get(element, "checkVisibility");
    if (typeof checkVisibility === "function") {
      if (
        Reflect.apply(checkVisibility, element, [
          { checkOpacity: true, checkVisibilityCSS: true },
        ]) === false
      ) {
        return false;
      }
    }
    if (element.getClientRects().length === 0) return false;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
  }

  return true;
}

/** True when a visible dialog, alertdialog, menu, or listbox overlay is currently open in the DOM. */
export function hasOpenOverlayLayer(
  root: OverlayQueryRoot | null = typeof document === "undefined" ? null : document,
): boolean {
  if (root === null || typeof root.querySelectorAll !== "function") return false;
  const matches = root.querySelectorAll(OVERLAY_LAYER_SELECTOR);
  for (let i = 0; i < matches.length; i += 1) {
    if (isOverlayElementOpen(matches[i])) return true;
  }
  return false;
}

export interface ShortcutEventLike {
  defaultPrevented: boolean;
  isComposing: boolean;
  keyCode: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  target: EventTarget | EditableTargetLike | null;
}

/**
 * Pure guard deciding whether an app-level shortcut may handle `event`.
 *
 * Enforces:
 * - Never intercepts already-handled (`defaultPrevented`) events
 * - Never intercepts IME composition (`isComposing` or `keyCode === 229`)
 * - Never registers or handles reserved browser/OS chords (`Cmd/Ctrl+T/W/R/L/C/V/X/Z`)
 * - Never intercepts `Alt`-modified text input when the shortcut does not declare `alt`
 * - Suppresses single-key shortcuts inside editable controls and open dialogs/menus/listboxes
 */
export function shouldHandleShortcut(
  event: ShortcutEventLike,
  shortcut: Pick<AppShortcut, "keys" | "allowInInputs" | "allowInOverlays" | "isDisabled">,
  root: OverlayQueryRoot | null = typeof document === "undefined" ? null : document,
): boolean {
  if (shortcut.isDisabled) return false;
  if (event.defaultPrevented) return false;
  if (isImeEvent(event)) return false;
  if (isReservedBrowserChord(shortcut.keys)) return false;

  const { mods } = parseChord(shortcut.keys);
  // Protect Alt/Option-modified text entry across international keyboard layouts.
  if (event.altKey && !mods.has("alt")) return false;

  if (!shortcut.allowInInputs && isEditableTarget(event.target)) return false;

  if (isSingleKeyShortcut(shortcut.keys) && !shortcut.allowInOverlays) {
    if (hasOpenOverlayLayer(root)) return false;
  }

  return true;
}

/**
 * Standardized app shortcut registration backed by Astryx `useHotkeys`.
 * Drops reserved browser/OS chords and enforces IME, Alt-text, editable-target,
 * and open-overlay guards consistently across the app.
 */
export function useAppShortcuts(shortcuts: readonly AppShortcut[]): void {
  const safeHotkeys: Hotkey[] = shortcuts
    .filter((shortcut) => !isReservedBrowserChord(shortcut.keys))
    .map((shortcut) => {
      const entry: Hotkey = {
        keys: shortcut.keys,
        onPress: (event) => {
          // useHotkeys already calls preventDefault() before invoking onPress;
          // pass defaultPrevented: false so the remaining guards run accurately.
          if (
            !shouldHandleShortcut(
              {
                defaultPrevented: false,
                isComposing: event.isComposing,
                keyCode: event.keyCode,
                altKey: event.altKey,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                target: event.target,
              },
              shortcut,
            )
          ) {
            return;
          }
          shortcut.onPress(event);
        },
      };
      if (shortcut.allowInInputs !== undefined) entry.allowInInputs = shortcut.allowInInputs;
      if (shortcut.isDisabled !== undefined) entry.isDisabled = shortcut.isDisabled;
      return entry;
    });

  useHotkeys(safeHotkeys);
}
