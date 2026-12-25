import { describe, expect, it } from "vitest";
import {
  hasOpenOverlayLayer,
  isEditableTarget,
  isImeEvent,
  isReservedBrowserChord,
  isSingleKeyShortcut,
  shouldHandleShortcut,
  type ShortcutEventLike,
} from "./shortcuts.ts";

function event(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    defaultPrevented: false,
    isComposing: false,
    keyCode: 63,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    target: null,
    ...overrides,
  };
}

const NO_OVERLAY_DOC = { querySelectorAll: () => [] };
const CLOSED_DIALOG_DOC = {
  querySelectorAll: () => [
    {
      tagName: "DIALOG",
      open: false,
      hasAttribute: (name: string) => name === "role",
      getAttribute: (name: string) => (name === "role" ? "dialog" : null),
    },
    {
      tagName: "DIV",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-hidden" ? "true" : null),
    },
    {
      tagName: "DIV",
      hasAttribute: () => false,
      getAttribute: () => null,
      closest: () => ({ tagName: "DIALOG" }),
    },
  ],
};
const OPEN_OVERLAY_DOC = {
  querySelectorAll: () => [
    {
      tagName: "DIALOG",
      open: true,
      hasAttribute: (name: string) => name === "open",
      getAttribute: () => null,
    },
  ],
};

describe("keyboard shortcut guardrails", () => {
  it("recognizes IME composition via isComposing and keyCode 229", () => {
    expect(isImeEvent({ isComposing: true, keyCode: 65 })).toBe(true);
    expect(isImeEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeEvent({ isComposing: false, keyCode: 65 })).toBe(false);

    expect(shouldHandleShortcut(event({ isComposing: true }), { keys: "?" }, NO_OVERLAY_DOC)).toBe(
      false,
    );
    expect(shouldHandleShortcut(event({ keyCode: 229 }), { keys: "mod+k" }, NO_OVERLAY_DOC)).toBe(
      false,
    );
  });

  it("blocks reserved browser and OS chords across mod/cmd/ctrl/meta aliases", () => {
    for (const chord of [
      "mod+t",
      "mod+w",
      "mod+r",
      "mod+l",
      "mod+c",
      "mod+v",
      "mod+x",
      "mod+z",
      "ctrl+t",
      "cmd+w",
      "meta+r",
      "ctrl+c",
      "mod+shift+z",
      "mod+shift+r",
    ]) {
      expect(isReservedBrowserChord(chord)).toBe(true);
      expect(shouldHandleShortcut(event(), { keys: chord }, NO_OVERLAY_DOC)).toBe(false);
    }

    expect(isReservedBrowserChord("mod+k")).toBe(false);
    expect(isReservedBrowserChord("?")).toBe(false);
    expect(isReservedBrowserChord("escape")).toBe(false);
  });

  it("never intercepts Alt-modified text input when shortcut does not declare alt", () => {
    expect(shouldHandleShortcut(event({ altKey: true }), { keys: "?" }, NO_OVERLAY_DOC)).toBe(
      false,
    );
    expect(shouldHandleShortcut(event({ altKey: true }), { keys: "mod+k" }, NO_OVERLAY_DOC)).toBe(
      false,
    );
    expect(shouldHandleShortcut(event({ altKey: true }), { keys: "alt+k" }, NO_OVERLAY_DOC)).toBe(
      true,
    );
  });

  it("suppresses single-key shortcuts inside editable controls", () => {
    const input = { tagName: "INPUT" };
    const textarea = { tagName: "TEXTAREA" };
    const select = { tagName: "SELECT" };
    const contentEditable = { isContentEditable: true };
    const textboxRole = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "textbox" : null),
    };
    const searchboxRole = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "searchbox" : null),
    };
    const comboboxRole = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "combobox" : null),
    };
    const nestedInEditable = {
      tagName: "SPAN",
      closest: () => ({ nodeType: 1 }),
    };

    for (const target of [
      input,
      textarea,
      select,
      contentEditable,
      textboxRole,
      searchboxRole,
      comboboxRole,
      nestedInEditable,
    ]) {
      expect(isEditableTarget(target)).toBe(true);
      for (const key of ["?", "j", "k", "a", "s"]) {
        expect(isSingleKeyShortcut(key)).toBe(true);
        expect(shouldHandleShortcut(event({ target }), { keys: key }, NO_OVERLAY_DOC)).toBe(false);
      }
      expect(
        shouldHandleShortcut(
          event({ target }),
          { keys: "mod+k", allowInInputs: true },
          NO_OVERLAY_DOC,
        ),
      ).toBe(true);
    }
  });

  it("suppresses single-key shortcuts while a dialog, menu, or listbox is open", () => {
    expect(hasOpenOverlayLayer(NO_OVERLAY_DOC)).toBe(false);
    expect(hasOpenOverlayLayer(CLOSED_DIALOG_DOC)).toBe(false);
    expect(hasOpenOverlayLayer(OPEN_OVERLAY_DOC)).toBe(true);

    for (const key of ["?", "j", "k", "a", "s"]) {
      expect(shouldHandleShortcut(event(), { keys: key }, OPEN_OVERLAY_DOC)).toBe(false);
      expect(shouldHandleShortcut(event(), { keys: key }, CLOSED_DIALOG_DOC)).toBe(true);
      expect(shouldHandleShortcut(event(), { keys: key }, NO_OVERLAY_DOC)).toBe(true);
    }

    // Modifier shortcuts such as Cmd/Ctrl+K can still toggle their overlay.
    expect(shouldHandleShortcut(event(), { keys: "mod+k" }, OPEN_OVERLAY_DOC)).toBe(true);
  });

  it("ignores defaultPrevented events and disabled shortcuts", () => {
    expect(
      shouldHandleShortcut(event({ defaultPrevented: true }), { keys: "?" }, NO_OVERLAY_DOC),
    ).toBe(false);
    expect(shouldHandleShortcut(event(), { keys: "?", isDisabled: true }, NO_OVERLAY_DOC)).toBe(
      false,
    );
  });
});
