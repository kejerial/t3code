import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  NonNegativeInt,
  PlanId,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2Command,
  OrchestrationV2PlanArtifact,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  buildDeterministicRolloverBrief,
  countRolloverMetrics,
  deriveRolloverIds,
  isRolloverEligibleCommand,
  isRolloverEligibleThread,
  nextRolloverTitle,
  type RolloverEligibleThreadInput,
} from "./SessionRolloverService.ts";
import { makeMessage, makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";

const now = DateTime.makeUnsafe("2026-04-01T12:00:00.000Z");
const threadId = ThreadId.make("thread-source");

function baseDispatchCommand(
  overrides: Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = {},
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  return {
    type: "message.dispatch",
    commandId: CommandId.make("cmd-1"),
    threadId,
    messageId: MessageId.make("msg-1"),
    text: "Continue working on the refactor",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
    allowRollover: true,
    ...overrides,
  };
}

function baseEligibleProjection(
  overrides: Partial<RolloverEligibleThreadInput> = {},
): RolloverEligibleThreadInput {
  return {
    thread: makeThread(threadId, now),
    runs: [makeRun(threadId, RunId.make("run-1"), now, { ordinal: 1, status: "completed" })],
    runtimeRequests: [],
    subagents: [],
    turnItems: [],
    providerThreads: [],
    ...overrides,
  };
}

function makeCompactionItem(input: {
  readonly id: string;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: "completed" | "failed" | "running";
}): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(input.id),
    threadId,
    runId: input.runId,
    nodeId: NodeId.make(`node:${input.runId}`),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status,
    title: "Context compacted",
    startedAt: now,
    completedAt: input.status === "running" ? null : now,
    updatedAt: now,
    type: "compaction",
    driver: ProviderDriverKind.make("codex"),
    summary: "Compacted",
  };
}

function makeScheduledPromptItem(input: {
  readonly id: string;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly ordinal: number;
}): OrchestrationV2TurnItem {
  return {
    createdBy: "agent",
    creationSource: "server",
    id: TurnItemId.make(input.id),
    threadId,
    runId: input.runId,
    nodeId: NodeId.make(`node:${input.runId}`),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "user_message",
    messageId: input.messageId,
    inputIntent: "turn_start",
    text: "Scheduled check",
    attachments: [],
    scheduledTaskId: ScheduledTaskId.make("sched-1"),
  };
}

describe("SessionRolloverService", () => {
  describe("isRolloverEligibleCommand", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly command: OrchestrationV2Command;
      readonly expected: boolean;
    }> = [
      {
        name: "allows user message.dispatch with allowRollover=true and start_immediately",
        command: baseDispatchCommand(),
        expected: true,
      },
      {
        name: "allows queue_after_active without explicitQueue",
        command: baseDispatchCommand({ dispatchMode: { type: "queue_after_active" } }),
        expected: true,
      },
      {
        name: "rejects missing allowRollover",
        command: baseDispatchCommand({ allowRollover: undefined }),
        expected: false,
      },
      {
        name: "rejects non-user createdBy",
        command: baseDispatchCommand({ createdBy: "agent" }),
        expected: false,
      },
      {
        name: "rejects slash command messages",
        command: baseDispatchCommand({ text: "/compact" }),
        expected: false,
      },
      {
        name: "rejects freshContext",
        command: baseDispatchCommand({ freshContext: true }),
        expected: false,
      },
      {
        name: "rejects idleCompaction",
        command: baseDispatchCommand({
          idleCompaction: "onReturn",
        }),
        expected: false,
      },
      {
        name: "rejects guestMessageId",
        command: baseDispatchCommand({ guestMessageId: GuestMessageId.make("gm-1") }),
        expected: false,
      },
      {
        name: "rejects sourcePlanRef",
        command: baseDispatchCommand({
          sourcePlanRef: { threadId, planId: PlanId.make("plan-1") },
        }),
        expected: false,
      },
      {
        name: "rejects outputSchema",
        command: baseDispatchCommand({ outputSchema: { type: "object" } }),
        expected: false,
      },
      {
        name: "rejects scheduledTaskId",
        command: baseDispatchCommand({ scheduledTaskId: ScheduledTaskId.make("task-1") }),
        expected: false,
      },
      {
        name: "rejects senderThreadId",
        command: baseDispatchCommand({ senderThreadId: ThreadId.make("other-thread") }),
        expected: false,
      },
      {
        name: "rejects manualContinuationOfRunId",
        command: baseDispatchCommand({ manualContinuationOfRunId: RunId.make("run-1") }),
        expected: false,
      },
      {
        name: "rejects restartContinuationOfRunId",
        command: baseDispatchCommand({ restartContinuationOfRunId: RunId.make("run-1") }),
        expected: false,
      },
      {
        name: "rejects usageLimitContinuationOfRunId",
        command: baseDispatchCommand({ usageLimitContinuationOfRunId: RunId.make("run-1") }),
        expected: false,
      },
      {
        name: "rejects steerFollowUpOfRunId",
        command: baseDispatchCommand({ steerFollowUpOfRunId: RunId.make("run-1") }),
        expected: false,
      },
      {
        name: "rejects explicitQueue",
        command: baseDispatchCommand({
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
        }),
        expected: false,
      },
      {
        name: "rejects steer deliveryIntent",
        command: baseDispatchCommand({ deliveryIntent: "steer" }),
        expected: false,
      },
      {
        name: "rejects restart deliveryIntent",
        command: baseDispatchCommand({ deliveryIntent: "restart" }),
        expected: false,
      },
      {
        name: "rejects steer_active dispatchMode",
        command: baseDispatchCommand({
          dispatchMode: { type: "steer_active", targetRunId: RunId.make("run-1") },
        }),
        expected: false,
      },
    ];

    it.each(cases)("$name", (testCase) => {
      expect(isRolloverEligibleCommand(testCase.command)).toBe(testCase.expected);
    });
  });

  describe("isRolloverEligibleThread", () => {
    const pendingRequest: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("req-1"),
      nodeId: NodeId.make("node-1"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    };

    const runningSubagent: OrchestrationV2Subagent = {
      id: NodeId.make("sub-1"),
      threadId,
      runId: RunId.make("run-1"),
      parentNodeId: NodeId.make("node-1"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: ThreadId.make("child-1"),
      nativeTaskRef: null,
      prompt: "Do work",
      title: "Worker",
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      updatedAt: now,
      completedAt: null,
    };

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: RolloverEligibleThreadInput;
      readonly expected: boolean;
    }> = [
      {
        name: "allows idle listed top-level thread",
        input: baseEligibleProjection(),
        expected: true,
      },
      {
        name: "rejects subagent thread",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, {
            lineage: {
              parentThreadId: ThreadId.make("parent-1"),
              relationshipToParent: "subagent",
              rootThreadId: ThreadId.make("parent-1"),
            },
          }),
        }),
        expected: false,
      },
      {
        name: "rejects fork thread with parentThreadId",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, {
            lineage: {
              parentThreadId: ThreadId.make("parent-1"),
              relationshipToParent: "fork",
              rootThreadId: ThreadId.make("parent-1"),
            },
          }),
        }),
        expected: false,
      },
      {
        name: "rejects aside kind",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, { kind: "aside" }),
        }),
        expected: false,
      },
      {
        name: "rejects delegatedFrom thread",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, {
            delegatedFrom: {
              environmentId: EnvironmentId.make("env-remote"),
              threadId: ThreadId.make("remote-1"),
              title: "Remote",
            },
          }),
        }),
        expected: false,
      },
      {
        name: "rejects already rolledOverTo thread",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, {
            rolledOverTo: { threadId: ThreadId.make("next-thread") },
          }),
        }),
        expected: false,
      },
      {
        name: "rejects archived thread",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, { archivedAt: now }),
        }),
        expected: false,
      },
      {
        name: "rejects settled thread",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, { settledAt: now }),
        }),
        expected: false,
      },
      {
        name: "rejects active running run",
        input: baseEligibleProjection({
          runs: [makeRun(threadId, RunId.make("run-2"), now, { ordinal: 2, status: "running" })],
        }),
        expected: false,
      },
      {
        name: "rejects queued run",
        input: baseEligibleProjection({
          runs: [makeRun(threadId, RunId.make("run-2"), now, { ordinal: 2, status: "queued" })],
        }),
        expected: false,
      },
      {
        name: "rejects pending runtime request",
        input: baseEligibleProjection({ runtimeRequests: [pendingRequest] }),
        expected: false,
      },
      {
        name: "rejects pending guest message",
        input: baseEligibleProjection({
          thread: makeThread(threadId, now, {
            guestShare: {
              id: GuestShareId.make("share-1"),
              host: "guest.test",
              createdAt: DateTime.formatIso(now),
              expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
              guestName: "Guest",
              messages: [
                {
                  id: GuestMessageId.make("gm-1"),
                  text: "hello",
                  status: "pending",
                  submittedAt: DateTime.formatIso(now),
                  attachments: [],
                },
              ],
            },
          }),
        }),
        expected: false,
      },
      {
        name: "rejects running subagent",
        input: baseEligibleProjection({ subagents: [runningSubagent] }),
        expected: false,
      },
    ];

    it.each(cases)("$name", (testCase) => {
      expect(isRolloverEligibleThread(testCase.input, DateTime.toEpochMillis(now))).toBe(
        testCase.expected,
      );
    });
  });

  describe("countRolloverMetrics", () => {
    it("counts 34 vs 35 runs and 1 vs 2 compactions accurately", () => {
      const runs34 = Array.from({ length: 34 }, (_, index) =>
        makeRun(threadId, RunId.make(`run-${index + 1}`), now, {
          ordinal: index + 1,
          status: "completed",
        }),
      );
      expect(countRolloverMetrics({ runs: runs34, turnItems: [] })).toEqual({
        runCount: 34,
        compactionCount: 0,
      });

      const runs35 = [
        ...runs34,
        makeRun(threadId, RunId.make("run-35"), now, { ordinal: 35, status: "completed" }),
      ];
      expect(countRolloverMetrics({ runs: runs35, turnItems: [] })).toEqual({
        runCount: 35,
        compactionCount: 0,
      });

      const oneCompaction = [
        makeCompactionItem({
          id: "c-1",
          runId: RunId.make("run-10"),
          ordinal: 1,
          status: "completed",
        }),
        makeCompactionItem({
          id: "c-failed",
          runId: RunId.make("run-12"),
          ordinal: 2,
          status: "failed",
        }),
      ];
      expect(countRolloverMetrics({ runs: runs34, turnItems: oneCompaction })).toEqual({
        runCount: 34,
        compactionCount: 1,
      });

      const twoCompactions = [
        ...oneCompaction,
        makeCompactionItem({
          id: "c-2",
          runId: RunId.make("run-20"),
          ordinal: 3,
          status: "completed",
        }),
      ];
      expect(countRolloverMetrics({ runs: runs34, turnItems: twoCompactions })).toEqual({
        runCount: 34,
        compactionCount: 2,
      });
    });

    it("respects /clear boundary and excludes scheduled fresh, rolled_back, and cancelled-before-start runs", () => {
      const scheduledMsgId = MessageId.make("msg-sched-fresh");
      const runs = [
        makeRun(threadId, RunId.make("run-1"), now, { ordinal: 1, status: "completed" }),
        makeRun(threadId, RunId.make("run-2"), now, { ordinal: 2, status: "completed" }),
        // /clear boundary at ordinal 3
        makeRun(threadId, RunId.make("run-3"), now, {
          ordinal: 3,
          status: "completed",
          freshContext: true,
        }),
        // Scheduled fresh run should NOT reset boundary and should NOT be counted
        makeRun(threadId, RunId.make("run-4"), now, {
          ordinal: 4,
          status: "completed",
          freshContext: true,
          userMessageId: scheduledMsgId,
        }),
        // Cancelled before start should NOT be counted
        makeRun(threadId, RunId.make("run-5"), now, {
          ordinal: 5,
          status: "cancelled",
          startedAt: null,
        }),
        // Rolled back should NOT be counted
        makeRun(threadId, RunId.make("run-6"), now, { ordinal: 6, status: "rolled_back" }),
        // Normal completed run after boundary
        makeRun(threadId, RunId.make("run-7"), now, { ordinal: 7, status: "completed" }),
      ];
      const turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [
        // Compaction before boundary should NOT be counted
        makeCompactionItem({
          id: "c-before",
          runId: RunId.make("run-2"),
          ordinal: 1,
          status: "completed",
        }),
        // Prompt marking run-4 as scheduled fresh
        makeScheduledPromptItem({
          id: "u-sched",
          runId: RunId.make("run-4"),
          messageId: scheduledMsgId,
          ordinal: 2,
        }),
        // Compaction inside scheduled fresh run should NOT be counted
        makeCompactionItem({
          id: "c-sched",
          runId: RunId.make("run-4"),
          ordinal: 3,
          status: "completed",
        }),
        // Compaction after boundary on normal run counts
        makeCompactionItem({
          id: "c-after",
          runId: RunId.make("run-7"),
          ordinal: 4,
          status: "completed",
        }),
      ];

      expect(countRolloverMetrics({ runs, turnItems })).toEqual({
        runCount: 2, // run-3 and run-7
        compactionCount: 1, // c-after
      });
    });
  });

  describe("nextRolloverTitle", () => {
    it("increments part numbers without stripping unrelated parenthesized suffixes", () => {
      expect(nextRolloverTitle("Fix bug (2024)", undefined)).toBe("Fix bug (2024) (2)");
      expect(nextRolloverTitle("Fix bug (2024) (2)", 2)).toBe("Fix bug (2024) (3)");
      expect(nextRolloverTitle("Fix bug (2024) (3)", 3)).toBe("Fix bug (2024) (4)");
      expect(nextRolloverTitle("Session (1)", 1)).toBe("Session (1) (2)");
    });
  });

  describe("deriveRolloverIds", () => {
    it("produces deterministic ids for the same source thread and command", () => {
      const first = deriveRolloverIds(threadId, CommandId.make("cmd-abc"));
      const second = deriveRolloverIds(threadId, CommandId.make("cmd-abc"));
      const different = deriveRolloverIds(threadId, CommandId.make("cmd-xyz"));
      expect(first).toEqual(second);
      expect(first.newThreadId).not.toBe(different.newThreadId);
      expect(first.rolloverCommandId).toBe(CommandId.make("rollover:cmd-abc"));
    });
  });

  describe("buildDeterministicRolloverBrief", () => {
    it("builds a concise structured brief with goal, workspace, plan, recent turns, files, and read hint", () => {
      const thread = makeThread(threadId, now, {
        title: "Implement session rollover",
        branch: "feat/session-rollover",
        worktreePath: "/tmp/worktree-rollover",
        issues: [
          {
            tracker: IssueTrackerKind.make("github"),
            host: "github.com",
            scope: "pingdotgg/t3code",
            key: "#42",
            displayKey: "#42",
            projectId: ProjectId.make("project-1"),
            url: "https://github.com/pingdotgg/t3code/issues/42",
            title: "Auto rollover",
            source: "manual",
            linkedAt: DateTime.formatIso(now),
          },
        ],
      });
      const run1 = makeRun(threadId, RunId.make("run-1"), now, { ordinal: 1, status: "completed" });
      const messages = [
        makeMessage(threadId, MessageId.make("m-1"), now, {
          runId: run1.id,
          role: "user",
          text: "Build automatic session rollover for long threads.",
        }),
        makeMessage(threadId, MessageId.make("m-2"), now, {
          runId: run1.id,
          role: "assistant",
          text: "Added contract fields and projection plumbing.",
        }),
      ];
      const plans: ReadonlyArray<OrchestrationV2PlanArtifact> = [
        {
          id: PlanId.make("plan-1"),
          threadId,
          runId: run1.id,
          nodeId: NodeId.make("node-1"),
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "s1", text: "Contracts", status: "completed" },
            { id: "s2", text: "Server rollover", status: "running" },
          ],
        },
      ];
      const checkpoints: ReadonlyArray<OrchestrationV2Checkpoint> = [
        {
          id: CheckpointId.make("cp-1"),
          threadId,
          scopeId: CheckpointScopeId.make("scope-1"),
          runId: run1.id,
          nodeId: NodeId.make("node-1"),
          parentCheckpointId: null,
          ordinalWithinScope: NonNegativeInt.make(1),
          appRunOrdinal: PositiveInt.make(1),
          ref: CheckpointRef.make("refs/t3/checkpoints/1"),
          status: "ready",
          files: [
            {
              path: "apps/server/src/orchestration-v2/Orchestrator.ts",
              kind: TrimmedNonEmptyString.make("modified"),
              additions: 10,
              deletions: 2,
            },
          ],
          capturedAt: now,
        },
      ];

      const brief = buildDeterministicRolloverBrief({
        thread,
        runs: [run1],
        turnItems: [],
        messages,
        plans,
        checkpoints,
      });

      expect(brief).toContain(`Session rolled over from thread ${threadId} (Part 1) -> Part 2.`);
      expect(brief).toContain("Implement session rollover");
      expect(brief).toContain("branch=feat/session-rollover");
      expect(brief).toContain("worktree=/tmp/worktree-rollover");
      expect(brief).toContain("issues=#42");
      expect(brief).toContain("Completed (1/2): Contracts");
      expect(brief).toContain("Open items: Server rollover");
      expect(brief).toContain("Recent outcomes:");
      expect(brief).toContain("Touched files: apps/server/src/orchestration-v2/Orchestrator.ts");
      expect(brief).toContain(`t3_thread_read({ threadId: "${threadId}", view: "activity" })`);
    });
  });
});
