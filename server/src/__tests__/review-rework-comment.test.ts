import { describe, expect, it } from "vitest";
import { isHumanReviewReworkComment } from "../routes/issues.ts";

// Lokaler Patch: Ein Kommentar eines Menschen im Review markiert den Wake als Nacharbeit.
describe("isHumanReviewReworkComment", () => {
  const base = {
    actorType: "user" as const,
    selfComment: false,
    statusAtComment: "in_review",
    statusAfterComment: "in_review",
    assigneeAgentId: "agent-1",
  };

  it("marks a human comment on a review issue as rework", () => {
    expect(isHumanReviewReworkComment(base)).toBe(true);
  });

  it.each([
    { actorType: "agent" as const },
    { selfComment: true },
    { statusAtComment: "in_progress" },
    { statusAtComment: "done" },
    { statusAfterComment: "done" },
    { assigneeAgentId: null },
  ])("does not mark rework: %j", override => {
    expect(isHumanReviewReworkComment({ ...base, ...override })).toBe(false);
  });
});
