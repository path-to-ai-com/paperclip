import { describe, expect, it } from "vitest";
import {
  shouldAutoCheckoutIssueForWake,
} from "../services/heartbeat.ts";

describe("shouldAutoCheckoutIssueForWake", () => {
  it.each([
    { issueAssigneeAgentId: "another-agent" }, { isDependencyReady: false },
    { issueStatus: "done" }, { issueStatus: "cancelled" }, { issueStatus: "in_review" },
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

  // Lokaler Patch: Nacharbeit nach einem Kommentar im Review.
  it("checks out a review issue when a human comment asked for rework", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_commented", reviewReworkRequested: true },
      issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(true);
  });

  it("leaves a review issue in review for a comment wake without the rework marker", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_commented" },
      issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(false);
  });

  it("does not reopen a done issue through the rework marker", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_commented", reviewReworkRequested: true },
      issueStatus: "done",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(false);
  });

  it("does not take over a review issue assigned to another agent", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_commented", reviewReworkRequested: true },
      issueStatus: "in_review",
      issueAssigneeAgentId: "another-agent",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(false);
  });
  // Lokaler Patch: Reparatur- und Zustell-Läufe holen das Ticket aus der Prüfung.
  it.each([
    { wakeReason: "issue_review_path_lost", reviewPathRecoveryAttempt: 1 },
    { wakeReason: "issue_commented", source: "tool_action_review", interactionId: "i-1", interactionStatus: "accepted" },
    { wakeReason: "cockpit_accepted", wakeSource: "assignment", source: "cockpit:c-1:80", pluginKey: "pathtoai.cockpit-continuation" },
  ])("checks out a review issue for a run that works on it: %j", contextSnapshot => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot, issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1",
    })).toBe(true);
  });

  it("does not reopen a done issue through a review-path recovery wake", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_review_path_lost" }, issueStatus: "done",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1",
    })).toBe(false);
  });

  it("does not take over a review issue of another agent through a tool-action delivery", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_commented", source: "tool_action_review" }, issueStatus: "in_review",
      issueAssigneeAgentId: "another-agent", isDependencyReady: true, agentId: "agent-1",
    })).toBe(false);
  });

  it("does not take a review issue through a cockpit wake from another plugin", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "cockpit_accepted", pluginKey: "someone.else" }, issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1",
    })).toBe(false);
  });

  it("does not reopen a done issue through a cockpit decision", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "cockpit_accepted", pluginKey: "pathtoai.cockpit-continuation" }, issueStatus: "done",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1",
    })).toBe(false);
  });
});
