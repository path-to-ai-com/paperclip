import { describe, expect, it } from "vitest";
import {
  shouldAutoCheckoutIssueForWake,
} from "../services/heartbeat.ts";

describe("shouldAutoCheckoutIssueForWake", () => {
  it.each([
    { issueAssigneeAgentId: "another-agent" }, { isDependencyReady: false },
    { issueStatus: "done" }, { issueStatus: "cancelled" },
    { contextSnapshot: {} }, { contextSnapshot: { wakeReason: "issue_comment_mentioned" } },
    { contextSnapshot: { wakeReason: "source_scoped_recovery_action" } },
    { contextSnapshot: { wakeReason: "execution_resumed" } },
    { contextSnapshot: { wakeReason: "context_compaction", contextCompactionRequestId: "req-1" } },
  ])("does not grant an automatic checkout outside the eligible assigned wake: %j", override => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_assigned" }, issueStatus: "todo",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1", ...override,
    })).toBe(false);
  });

  it("auto-checks out an assigned todo issue for an actionable wake", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_assigned" },
      issueStatus: "todo",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(true);
  });

  it("leaves an idle review issue in review without an actionable wake", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: {},
      issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(false);
  });

  it("does not auto-checkout pending execution-review state even if the row status is todo", () => {
    const reviewerAgentId = "11111111-1111-4111-8111-111111111111";
    const coderAgentId = "22222222-2222-4222-8222-222222222222";
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_recovery_action_restored" },
      issueStatus: "todo",
      issueAssigneeAgentId: reviewerAgentId,
      issueExecutionState: {
        status: "pending",
        currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      isDependencyReady: true,
      agentId: reviewerAgentId,
    })).toBe(false);
  });

  // Lokaler Patch: Arbeitet der zuständige Agent, steht das Ticket auf in_progress.
  // Der Weckgrund spielt dafür keine Rolle, auch keiner, den es noch nicht gibt.
  it.each([
    { wakeReason: "issue_commented", source: "issue.comment" },
    { wakeReason: "issue_commented", source: "issue.interaction.withdraw" },
    { wakeReason: "issue_commented", source: "tool_action_review" },
    { wakeReason: "issue_review_path_lost", reviewPathRecoveryAttempt: 1 },
    { wakeReason: "issue_monitor_due", source: "issue.monitor" },
    { wakeReason: "issue_children_completed" },
    { wakeReason: "cockpit_accepted", pluginKey: "pathtoai.cockpit-continuation" },
    { wakeReason: "some_future_reason" },
  ])("checks out a review issue whatever woke its agent: %j", contextSnapshot => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot, issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1",
    })).toBe(true);
  });

  it.each([
    { issueStatus: "done" }, { issueStatus: "cancelled" }, { issueAssigneeAgentId: "another-agent" },
    { isDependencyReady: false }, { contextSnapshot: { wakeReason: "issue_comment_mentioned" } },
    { contextSnapshot: { wakeReason: "context_compaction", contextCompactionRequestId: "req-1" } },
  ])("keeps the general limits for a review issue: %j", override => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_commented" }, issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1", ...override,
    })).toBe(false);
  });
});
