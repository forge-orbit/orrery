import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown.tsx";

describe("Markdown report-local links (#412)", () => {
  it("keeps hash anchors in-page and avoids rewriting visit numbers as issue links", () => {
    const html = renderToStaticMarkup(
      <Markdown
        issueRefs={[{ id: "issue-2", number: 2, identifier: "OR-2", title: "Other issue" }]}
      >
        {
          "Review finding [blocker-1](#review-report-a-finding-blocker-1) (blocker, Reviewer bot, visit 2)"
        }
      </Markdown>,
    );
    expect(html).toContain('data-markdown=""');
    expect(html).toContain('href="#review-report-a-finding-blocker-1"');
    expect(html).not.toContain('href="/issues/issue-2"');
    expect(html).not.toMatch(
      /<a[^>]*href="#review-report-a-finding-blocker-1"[^>]*target="_blank"/,
    );
  });
});
