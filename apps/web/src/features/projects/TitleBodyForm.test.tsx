import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TitleBodyForm } from "./TitleBodyForm.tsx";

function renderForm(node: ReactNode): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
  );
}

describe("TitleBodyForm conflict warning", () => {
  it("does not render a conflict warning when latest matches the session base", () => {
    const html = renderForm(
      <TitleBodyForm
        idPrefix="edit-issue"
        titleLabel="Title"
        bodyLabel="Body"
        bodyRows={5}
        submitLabel="Save issue"
        fallbackError="Could not save."
        initialTitle="Original title"
        initialBody="Original body"
        latestTitle="Original title"
        latestBody="Original body"
        onReloadLatest={vi.fn<() => void>()}
        onSubmit={async () => {}}
      />,
    );

    expect(html).not.toContain("data-editor-conflict-warning");
    expect(html).not.toContain("Reload latest");
  });

  it("warns and offers reload when remote title, body, or extra fields diverge", () => {
    const html = renderForm(
      <TitleBodyForm
        idPrefix="edit-knowledge"
        titleLabel="Title"
        bodyLabel="Markdown content"
        bodyRows={5}
        submitLabel="Save knowledge"
        fallbackError="Could not save."
        initialTitle="Original title"
        initialBody="Original body"
        latestTitle="Updated elsewhere"
        latestBody="Original body"
        extraDirty
        conflictTitle="This document was updated while you were editing"
        onReloadLatest={vi.fn<() => void>()}
        onSubmit={async () => {}}
      />,
    );

    expect(html).toContain("data-editor-conflict-warning");
    expect(html).toContain("This document was updated while you were editing");
    expect(html).toContain("Your unsaved edits are preserved.");
    expect(html).toContain("Reload latest");
  });

  it("warns when only extraConflict (e.g. knowledge tags) changed remotely", () => {
    const html = renderForm(
      <TitleBodyForm
        idPrefix="edit-knowledge"
        titleLabel="Title"
        bodyLabel="Markdown content"
        bodyRows={5}
        submitLabel="Save knowledge"
        fallbackError="Could not save."
        initialTitle="Original title"
        initialBody="Original body"
        latestTitle="Original title"
        latestBody="Original body"
        extraConflict
        onReloadLatest={vi.fn<() => void>()}
        onSubmit={async () => {}}
      />,
    );

    expect(html).toContain("data-editor-conflict-warning");
    expect(html).toContain("Reload to see the latest version before saving.");
  });
});
