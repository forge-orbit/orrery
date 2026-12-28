import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DenseRow, DenseRowList } from "./DenseRow.tsx";
import { FeedbackBanner, ToastActionButton, type FeedbackBannerStatus } from "./FeedbackBanner.tsx";
import { PlanStepsList, type PlanStep } from "./PlanStepsList.tsx";
import {
  PRIORITY_BADGE_LABELS,
  PRIORITY_BADGE_LEVELS,
  PRIORITY_BADGE_TONES,
  PriorityBadge,
} from "./PriorityBadge.tsx";
import {
  STATUS_PILL_KINDS,
  STATUS_PILL_LABELS,
  STATUS_PILL_TONES,
  StatusPill,
} from "./StatusPill.tsx";

describe("StatusPill", () => {
  it("renders all 6 fixed issue statuses plus needs_input and active_agent with visible text labels", () => {
    expect(STATUS_PILL_KINDS).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "review",
      "done",
      "cancelled",
      "needs_input",
      "active_agent",
    ]);

    for (const status of STATUS_PILL_KINDS) {
      const html = renderToStaticMarkup(<StatusPill status={status} />);
      expect(html).toContain(`data-status-pill="${status}"`);
      expect(html).toContain(`data-status-tone="${STATUS_PILL_TONES[status]}"`);
      expect(html).toContain(STATUS_PILL_LABELS[status]);
    }
  });

  it("marks needs_input as attention and active_agent as agent with strong emphasis", () => {
    const needsInput = renderToStaticMarkup(<StatusPill status="needs_input" />);
    expect(needsInput).toContain('data-status-tone="attention"');
    expect(needsInput).toContain('data-status-emphasis="strong"');

    const activeAgent = renderToStaticMarkup(<StatusPill status="active_agent" />);
    expect(activeAgent).toContain('data-status-tone="agent"');
    expect(activeAgent).toContain('data-status-emphasis="strong"');

    const done = renderToStaticMarkup(<StatusPill status="done" />);
    expect(done).toContain('data-status-tone="success"');
    expect(done).not.toContain("data-status-emphasis");
  });

  it("supports custom label overrides while falling back to default on blank strings", () => {
    const custom = renderToStaticMarkup(<StatusPill status="active_agent" label="Working · 4m" />);
    expect(custom).toContain("Working · 4m");

    const blank = renderToStaticMarkup(<StatusPill status="review" label="   " />);
    expect(blank).toContain("Review");
  });

  it("supports md sizing and hiding the decorative icon", () => {
    const html = renderToStaticMarkup(
      <StatusPill status="in_progress" size="md" hasIcon={false} />,
    );
    expect(html).toContain('data-size="md"');
    expect(html).not.toContain("<svg");
    expect(html).toContain("In progress");
  });
});

describe("PriorityBadge", () => {
  it("renders all 5 priority levels with visible text labels and matching tones", () => {
    expect(PRIORITY_BADGE_LEVELS).toEqual(["urgent", "high", "medium", "low", "none"]);

    for (const priority of PRIORITY_BADGE_LEVELS) {
      const html = renderToStaticMarkup(<PriorityBadge priority={priority} />);
      expect(html).toContain(`data-priority-badge="${priority}"`);
      expect(html).toContain(`data-issue-priority="${priority}"`);
      expect(html).toContain(`data-priority-tone="${PRIORITY_BADGE_TONES[priority]}"`);
      expect(html).toContain(PRIORITY_BADGE_LABELS[priority]);
    }
  });

  it("applies strong emphasis only to urgent and supports compact label overrides", () => {
    const urgent = renderToStaticMarkup(<PriorityBadge priority="urgent" />);
    expect(urgent).toContain('data-priority-tone="error"');
    expect(urgent).toContain('data-priority-emphasis="strong"');

    const high = renderToStaticMarkup(<PriorityBadge priority="high" />);
    expect(high).toContain('data-priority-tone="error"');
    expect(high).not.toContain("data-priority-emphasis");

    const med = renderToStaticMarkup(<PriorityBadge priority="medium" label="Med" />);
    expect(med).toContain('data-priority-tone="attention"');
    expect(med).toContain("Med");

    const blank = renderToStaticMarkup(<PriorityBadge priority="low" label="" />);
    expect(blank).toContain("Low");
  });
});

describe("PlanStepsList", () => {
  it("handles null, undefined, and empty arrays cleanly", () => {
    expect(renderToStaticMarkup(<PlanStepsList steps={null} />)).toBe("");
    expect(renderToStaticMarkup(<PlanStepsList steps={undefined} />)).toBe("");
    expect(renderToStaticMarkup(<PlanStepsList steps={[]} />)).toBe("");

    const emptyWithText = renderToStaticMarkup(
      <PlanStepsList steps={null} emptyText="No plan reported yet." variant="card" />,
    );
    expect(emptyWithText).toContain('data-plan-steps-empty=""');
    expect(emptyWithText).toContain("No plan reported yet.");
    expect(emptyWithText).toContain("astryx-card");
  });

  it("renders done, now, and next steps with counts, progress bar, and aria-current", () => {
    const steps: PlanStep[] = [
      { title: "Read the issue and palette spec", status: "done" },
      { title: "Add Cmd+K shell and focus handling", status: "done" },
      { title: "Run keyboard tests", status: "now" },
      { title: "Open pull request", status: "next" },
    ];

    const html = renderToStaticMarkup(<PlanStepsList steps={steps} />);
    expect(html).toContain('data-plan-steps=""');
    expect(html).toContain('data-complete="false"');
    expect(html).toContain("Plan · 2 of 4 steps");
    expect(html).toContain("2/4");
    expect(html).toContain('data-plan-steps-progress="active"');
    expect(html).toContain('data-plan-step="done"');
    expect(html).toContain('data-plan-step="now"');
    expect(html).toContain('data-plan-step="next"');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('data-plan-step-icon="now"');
    expect(html).toContain('data-plan-step-status="done"');
    expect(html).toContain('data-plan-step-status="now"');
    expect(html).toContain('data-plan-step-status="next"');
    expect(html).toContain("Read the issue and palette spec");
    expect(html).toContain("Run keyboard tests");
    expect(html).toContain("Open pull request");
    expect(html).not.toContain("astryx-card");
  });

  it("marks single completed step as singular complete and supports card variant", () => {
    const html = renderToStaticMarkup(
      <PlanStepsList
        steps={[{ title: "Ship patch", status: "done" }]}
        variant="card"
        showProgressBar={false}
      />,
    );
    expect(html).toContain("astryx-card");
    expect(html).toContain("Plan · 1 of 1 step");
    expect(html).toContain('data-complete="true"');
    expect(html).not.toContain("data-plan-steps-progress");
  });
});

describe("DenseRowList and DenseRow", () => {
  it("renders unboxed dense rows with dividers and zero card wrapping", () => {
    const html = renderToStaticMarkup(
      <DenseRowList label="Project issues" hasOuterBorder>
        <DenseRow
          leading={<Text type="code">OJ-68</Text>}
          title="Wire Cmd+K palette"
          description="Keyboard-first navigation"
          meta={<StatusPill status="in_progress" />}
          trailing={<PriorityBadge priority="high" />}
          isInteractive
          isAttention
        />
        <DenseRow title="Clean up empty state copy" isSelected density="default" />
        <DenseRow
          title="Delete a shared workspace"
          description="Forge Orbit · Orrery · Updated 13d ago"
          meta={<StatusPill status="backlog" />}
          align="center"
        />
      </DenseRowList>,
    );

    expect(html).toContain('role="list"');
    expect(html).toContain('aria-label="Project issues"');
    expect(html).toContain('data-dividers="true"');
    expect(html).toContain('data-outer-border="true"');
    expect(html.match(/role="listitem"/g)).toHaveLength(3);
    expect(html).toContain('data-interactive="true"');
    expect(html).toContain('data-attention="true"');
    expect(html).toContain('data-selected="true"');
    expect(html).toContain('data-density="default"');
    expect(html.match(/data-align="start"/g)).toHaveLength(1);
    expect(html.match(/data-align="center"/g)).toHaveLength(2);
    expect(html).toContain("Wire Cmd+K palette");
    expect(html).toContain("Keyboard-first navigation");
    expect(html).not.toContain("astryx-card");
  });
});

describe("FeedbackBanner and ToastActionButton", () => {
  it("renders all four semantic statuses with Direction B scoping attributes", () => {
    const statuses: FeedbackBannerStatus[] = ["info", "warning", "error", "success"];
    for (const status of statuses) {
      const html = renderToStaticMarkup(
        <FeedbackBanner
          status={status}
          title={`${status} heading`}
          description={`${status} detail`}
          {...(status === "error" ? { role: "alert" as const } : {})}
          endContent={<Button label="Retry" size="sm" variant="secondary" />}
        />,
      );
      expect(html).toContain(`data-feedback-banner="${status}"`);
      expect(html).toContain(`data-status="${status}"`);
      expect(html).toContain(`${status} heading`);
      expect(html).toContain(`${status} detail`);
      expect(html).toContain("Retry");
    }

    const alertHtml = renderToStaticMarkup(
      <FeedbackBanner status="error" title="Save failed" role="alert" />,
    );
    expect(alertHtml).toContain('role="alert"');
  });

  it("supports section container and dismissable controls", () => {
    const html = renderToStaticMarkup(
      <FeedbackBanner
        status="info"
        title="SMTP is not configured yet"
        container="section"
        isDismissable
      />,
    );
    expect(html).toContain('data-feedback-banner="info"');
    expect(html).toContain('data-feedback-container="section"');
    expect(html).toContain('data-container="section"');
    expect(html).toContain("SMTP is not configured yet");
  });

  it("renders ToastActionButton as a button (never a raw anchor link)", () => {
    const html = renderToStaticMarkup(<ToastActionButton label="View issue" onClick={() => {}} />);
    expect(html).toMatch(/^<button\b/);
    expect(html).toContain('type="button"');
    expect(html).toContain('data-toast-action=""');
    expect(html).toContain('data-variant="ghost"');
    expect(html).toContain("View issue");
    expect(html).not.toContain("href=");
  });
});
