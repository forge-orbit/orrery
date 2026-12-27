import { readFileSync } from "node:fs";
import { Problem, type ReviewConflict } from "@orrery/contract";
import { describe, expect, it } from "vitest";
import { toProblem } from "./problem.ts";

const review: ReviewConflict = {
  issueId: "issue-1",
  expected: { visitId: "visit-1", attemptId: "dispatch-1", target: null },
  current: {
    issueId: "issue-1",
    visitId: "visit-1",
    attempt: null,
    warning: null,
  },
};

describe("Problem Details extensions", () => {
  it("passes typed extension members through the shared Problem contract", () => {
    const problem = toProblem({
      status: 409,
      code: "review_conflict",
      title: "The review changed before this action. Refresh the issue and try again.",
      extensions: { review },
    });

    expect(Problem.parse(problem)).toEqual(problem);
    expect(problem.review).toEqual(review);
    expect(problem).not.toHaveProperty("extensions");
  });

  it("keeps core members authoritative over extension input", () => {
    const problem = toProblem({
      status: 404,
      code: "not_found",
      title: "Not found.",
      extensions: {
        type: "urn:forged",
        title: "Forged title",
        status: 500,
        code: "forged",
        detail: "forged detail",
        errors: [{ pointer: "/forged", detail: "forged error" }],
        review,
      },
    });

    expect(problem).toMatchObject({
      type: "urn:orrery:problem:not_found",
      title: "Not found.",
      status: 404,
      code: "not_found",
    });
    expect(problem.detail).toBeUndefined();
    expect(problem.errors).toBeUndefined();
    expect(problem.review).toEqual(review);
  });

  it("rejects extension values that violate the typed Problem contract", () => {
    expect(() =>
      toProblem({
        status: 409,
        code: "review_conflict",
        title: "The review changed before this action. Refresh the issue and try again.",
        extensions: { review: { issueId: 42 } },
      }),
    ).toThrow(/Invalid input|expected/i);
  });

  it("keeps platform/problem.ts free of feature-specific review fields", () => {
    const source = readFileSync(new URL("./problem.ts", import.meta.url), "utf8");
    expect(source).not.toContain("ReviewConflict");
    expect(source).not.toMatch(/\breview\s*:/);
  });
});
