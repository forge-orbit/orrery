import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  OverlayDialog,
  OverlayDialogActions,
  OverlayDrawer,
  resolveOverlayDismiss,
} from "./index.ts";

describe("resolveOverlayDismiss", () => {
  it("always allows opening regardless of dirty or confirmation state", () => {
    expect(
      resolveOverlayDismiss({ nextOpen: true, isDirty: false, isConfirmingDiscard: false }),
    ).toBe("open");
    expect(
      resolveOverlayDismiss({ nextOpen: true, isDirty: true, isConfirmingDiscard: true }),
    ).toBe("open");
  });

  it("closes read-only and clean overlays immediately", () => {
    expect(
      resolveOverlayDismiss({ nextOpen: false, isDirty: false, isConfirmingDiscard: false }),
    ).toBe("close");
    expect(
      resolveOverlayDismiss({ nextOpen: false, isDirty: false, isConfirmingDiscard: true }),
    ).toBe("close");
  });

  it("shows inline discard confirmation instead of closing when dirty", () => {
    expect(
      resolveOverlayDismiss({ nextOpen: false, isDirty: true, isConfirmingDiscard: false }),
    ).toBe("confirm-discard");
  });

  it("returns to editing on a second Escape/close attempt while confirming discard", () => {
    expect(
      resolveOverlayDismiss({ nextOpen: false, isDirty: true, isConfirmingDiscard: true }),
    ).toBe("keep-editing");
  });
});

describe("OverlayDialog", () => {
  it("renders title, subtitle, scrollable body, and pinned footer actions", () => {
    const html = renderToStaticMarkup(
      <OverlayDialog
        isOpen
        onOpenChange={() => {}}
        title="Create a shared workspace"
        subtitle="Group projects, members, and agents."
        purpose="form"
        contentLabel="Create workspace form"
        footer={<OverlayDialogActions confirmLabel="Create workspace" />}
      >
        <Text as="p">Workspace form content</Text>
      </OverlayDialog>,
    );

    expect(html).toContain('data-overlay-dialog=""');
    expect(html).toContain('data-overlay-body=""');
    expect(html).toContain('data-overlay-footer=""');
    expect(html).toContain("Create a shared workspace");
    expect(html).toContain("Group projects, members, and agents.");
    expect(html).toContain("Workspace form content");
    expect(html).toContain('aria-label="Create workspace form"');
    expect(html).toContain('data-dialog-actions=""');
  });

  it("omits the header close button when purpose is required", () => {
    const html = renderToStaticMarkup(
      <OverlayDialog isOpen onOpenChange={() => {}} title="Action required" purpose="required">
        <Text as="p">Please confirm.</Text>
      </OverlayDialog>,
    );

    expect(html).toContain("Action required");
    expect(html).not.toContain('aria-label="Close"');
  });

  it("does not mount dialog content while closed", () => {
    const html = renderToStaticMarkup(
      <OverlayDialog isOpen={false} onOpenChange={() => {}} title="Closed dialog" purpose="form">
        <Text as="p">Hidden form field</Text>
      </OverlayDialog>,
    );

    expect(html).not.toContain("Hidden form field");
    expect(html).not.toContain('data-overlay-body=""');
  });
});

describe("OverlayDrawer", () => {
  it("renders an edge drawer with pinned header, scrollable region, and optional footer", () => {
    const html = renderToStaticMarkup(
      <OverlayDrawer
        isOpen
        onOpenChange={() => {}}
        title="Session preview"
        subtitle="OR-42"
        label="Session preview"
        purpose="info"
        contentLabel="Session preview"
        footer={<Button label="Done" variant="secondary" />}
      >
        <Text as="p">Live session output</Text>
      </OverlayDrawer>,
    );

    expect(html).toContain('data-overlay-drawer=""');
    expect(html).toContain('data-overlay-body=""');
    expect(html).toContain('data-overlay-footer=""');
    expect(html).toContain('aria-label="Session preview"');
    expect(html).toContain("OR-42");
    expect(html).toContain("Live session output");
    expect(html).toContain("Done");
  });
});
