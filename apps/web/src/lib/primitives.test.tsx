import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DialogActions, EmptyState, LoadingRows, PageFrame } from "./index.ts";

describe("PageFrame", () => {
  it("defaults to detail width and supports reading and wide variants", () => {
    const detail = renderToStaticMarkup(
      <PageFrame>
        <Text as="p">Detail body</Text>
      </PageFrame>,
    );
    expect(detail).toContain('data-page-frame="detail"');
    expect(detail).toContain("Detail body");

    const reading = renderToStaticMarkup(
      <PageFrame width="reading" as="main" gap={4} paddingBlock={6}>
        <Text as="p">Reading body</Text>
      </PageFrame>,
    );
    expect(reading).toContain("<main");
    expect(reading).toContain('data-page-frame="reading"');

    const wide = renderToStaticMarkup(
      <PageFrame width="wide">
        <Text as="p">Wide body</Text>
      </PageFrame>,
    );
    expect(wide).toContain('data-page-frame="wide"');
  });
});

describe("EmptyState", () => {
  it("renders heading, optional icon, description, and action slot", () => {
    const html = renderToStaticMarkup(
      <EmptyState
        heading="No issues yet"
        description="Create an issue to start tracking work."
        icon={<Icon icon="search" size="lg" />}
        action={<Button label="Create issue" variant="primary" />}
        headingLevel={2}
      />,
    );

    expect(html).toContain('data-empty-state="default"');
    expect(html).toContain("<h2");
    expect(html).toContain("No issues yet");
    expect(html).toContain("Create an issue to start tracking work.");
    expect(html).toContain("Create issue");
  });

  it("supports compact rendering with default heading level 3", () => {
    const html = renderToStaticMarkup(<EmptyState heading="All caught up" isCompact />);
    expect(html).toContain('data-empty-state="compact"');
    expect(html).toContain("<h3");
    expect(html).toContain("All caught up");
  });
});

describe("LoadingRows", () => {
  it("renders dense accessible status rows without wrapping in a Card", () => {
    const html = renderToStaticMarkup(<LoadingRows rows={3} label="Loading issues" />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="Loading issues"');
    expect(html).toContain('data-loading-rows=""');
    expect(html.match(/data-loading-row=""/g)).toHaveLength(3);
    expect(html).not.toContain("astryx-card");
  });

  it("supports leading placeholders and clamping negative row counts to zero", () => {
    const withLeading = renderToStaticMarkup(
      <LoadingRows rows={2} hasLeading hasTrailing={false} hasDividers={false} />,
    );
    expect(withLeading.match(/data-loading-row=""/g)).toHaveLength(2);
    expect(withLeading).not.toContain("astryx-divider");

    const empty = renderToStaticMarkup(<LoadingRows rows={-2} />);
    expect(empty.match(/data-loading-row=""/g)).toBeNull();
  });
});

describe("DialogActions", () => {
  it("renders secondary Cancel before primary Confirm by default", () => {
    const html = renderToStaticMarkup(
      <DialogActions confirmLabel="Save changes" onCancel={() => {}} />,
    );
    expect(html).toContain('data-dialog-actions=""');
    const cancelIndex = html.indexOf("Cancel");
    const confirmIndex = html.indexOf("Save changes");
    expect(cancelIndex).toBeGreaterThan(-1);
    expect(confirmIndex).toBeGreaterThan(cancelIndex);
    expect(html).toContain('data-variant="secondary"');
    expect(html).toContain('data-variant="primary"');
  });

  it("supports destructive submit buttons and disables Cancel while loading", () => {
    const submitHtml = renderToStaticMarkup(
      <DialogActions
        confirmLabel="Delete workspace"
        cancelLabel="Keep workspace"
        confirmVariant="destructive"
        confirmType="submit"
        onCancel={() => {}}
      />,
    );

    expect(submitHtml).toContain('data-variant="destructive"');
    expect(submitHtml).toContain('type="submit"');
    expect(submitHtml).toContain("Keep workspace");

    const loadingHtml = renderToStaticMarkup(
      <DialogActions
        confirmLabel="Delete workspace"
        cancelLabel="Keep workspace"
        confirmVariant="destructive"
        confirmType="submit"
        isConfirmLoading
        onCancel={() => {}}
      />,
    );

    expect(loadingHtml).toContain('aria-busy="true"');
    expect(loadingHtml).toContain('aria-disabled="true"');
  });
});
