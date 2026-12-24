import {
  CommandId,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { extractedTextPath } from "../attachmentPaths.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AttachmentClaims from "./AttachmentClaims.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export type RolloverMessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;

export interface RolloverEligibleThreadInput {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
}

export interface RolloverMetricsInput {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
}

export interface RolloverMetrics {
  readonly runCount: number;
  readonly compactionCount: number;
}

export interface RolloverBriefInput {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}

export interface RolloverDerivedIds {
  readonly newThreadId: ThreadId;
  readonly rolloverCommandId: CommandId;
}

export type RolloverDispatchResult = Orchestrator.OrchestratorV2DispatchResult & {
  readonly rolledOverToThreadId: ThreadId;
};

// Per-source-thread lock so concurrent sends to the same thread serialize rollover decisions.
const sourceThreadLocks = new Map<
  ThreadId,
  { readonly semaphore: Semaphore.Semaphore; users: number }
>();

function withSourceThreadLock<A, E, R>(
  threadId: ThreadId,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.flatMap(Semaphore.make(1), (candidate) =>
      Effect.sync(() => {
        const existing = sourceThreadLocks.get(threadId);
        const semaphore = existing?.semaphore ?? candidate;
        sourceThreadLocks.set(threadId, { semaphore, users: (existing?.users ?? 0) + 1 });
        return semaphore;
      }),
    ),
    (semaphore) => semaphore.withPermit(effect),
    () =>
      Effect.sync(() => {
        const existing = sourceThreadLocks.get(threadId);
        if (existing === undefined) return;
        if (existing.users <= 1) {
          sourceThreadLocks.delete(threadId);
        } else {
          existing.users -= 1;
        }
      }),
  );
}

function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
): boolean {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "OrchestratorSteerBlockedByQuestionError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}

export function isRolloverEligibleCommand(command: OrchestrationV2Command): boolean {
  if (command.type !== "message.dispatch") return false;
  if (command.allowRollover !== true) return false;
  if (command.createdBy !== "user") return false;
  if (isSlashCommandMessage({ role: "user", text: command.text })) return false;
  if (command.freshContext === true) return false;
  if (command.idleCompaction !== undefined) return false;
  if (command.guestMessageId !== undefined) return false;
  if (command.sourcePlanRef !== undefined) return false;
  if (command.outputSchema !== undefined) return false;
  if (command.notification !== undefined) return false;
  if (command.scheduledTaskId !== undefined) return false;
  if (command.senderThreadId !== undefined) return false;
  if (command.linkedSender !== undefined) return false;
  if (command.delegatedCompletion !== undefined) return false;
  if (
    command.manualContinuationOfRunId !== undefined ||
    command.restartContinuationOfRunId !== undefined ||
    command.usageLimitContinuationOfRunId !== undefined ||
    command.steerFollowUpOfRunId !== undefined
  ) {
    return false;
  }
  if (command.explicitQueue === true) return false;
  if (command.deliveryIntent === "steer" || command.deliveryIntent === "restart") return false;
  if (
    command.dispatchMode.type !== "start_immediately" &&
    command.dispatchMode.type !== "queue_after_active"
  ) {
    return false;
  }
  return true;
}

export function isRolloverEligibleThread(
  projection: RolloverEligibleThreadInput,
  _nowMs?: number,
): boolean {
  const { thread, runs, runtimeRequests, subagents, turnItems, providerThreads = [] } = projection;
  if (!isListedThreadLineage(thread.lineage) || thread.lineage.parentThreadId !== null) {
    return false;
  }
  if (
    thread.kind !== undefined ||
    thread.handoff !== undefined ||
    thread.workflowRun !== undefined ||
    thread.delegatedFrom !== undefined ||
    thread.rolledOverTo !== undefined
  ) {
    return false;
  }
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledAt !== null ||
    thread.settledOverride === "settled"
  ) {
    return false;
  }
  if (
    runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting" ||
        run.status === "queued",
    )
  ) {
    return false;
  }
  if (runtimeRequests.some((request) => request.status === "pending")) return false;
  if (thread.guestShare?.messages.some((message) => message.status === "pending")) return false;
  if (subagents.some((subagent) => isOrchestrationV2WorkActive(subagent.status))) return false;
  const latestRun = runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
    undefined,
  );
  const pendingBackgroundTasks = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems,
    activeProviderThreadId: thread.activeProviderThreadId,
    pullRequests: thread.pullRequests,
  });
  if (
    backgroundWorkHoldsCompletion(pendingBackgroundTasks) ||
    pendingBackgroundTasks.some(isPullRequestWatchTask)
  ) {
    return false;
  }
  return true;
}

const TERMINAL_COUNTED_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function countRolloverMetrics(input: RolloverMetricsInput): RolloverMetrics {
  const boundary = contextBoundaryOrdinal({ runs: input.runs, turnItems: input.turnItems });
  const countedRunIds = new Set<OrchestrationV2Run["id"]>();
  for (const run of input.runs) {
    if (run.ordinal < boundary) continue;
    if (!TERMINAL_COUNTED_RUN_STATUSES.has(run.status)) continue;
    if (cancelledBeforeStart(run)) continue;
    if (isScheduledFreshRun(run, input.turnItems)) continue;
    countedRunIds.add(run.id);
  }
  let compactionCount = 0;
  for (const item of input.turnItems) {
    if (
      item.type === "compaction" &&
      item.status === "completed" &&
      item.runId !== null &&
      countedRunIds.has(item.runId)
    ) {
      compactionCount += 1;
    }
  }
  return {
    runCount: countedRunIds.size,
    compactionCount,
  };
}

export function nextRolloverTitle(currentTitle: string, currentPart: number | undefined): string {
  const nextPart = (currentPart ?? 1) + 1;
  const suffix = currentPart !== undefined && currentPart >= 2 ? ` (${currentPart})` : null;
  const base =
    suffix !== null && currentTitle.endsWith(suffix)
      ? currentTitle.slice(0, -suffix.length)
      : currentTitle;
  return `${base} (${nextPart})`;
}

export function deriveRolloverIds(
  sourceThreadId: ThreadId,
  commandId: CommandId,
): RolloverDerivedIds {
  const digest = canonicalJsonDigest({ sourceThreadId, commandId }).slice(0, 24);
  return {
    newThreadId: ThreadId.make(`rollover-${digest}`),
    rolloverCommandId: CommandId.make(`rollover:${commandId}`),
  };
}

function snippet(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function buildDeterministicRolloverBrief(input: RolloverBriefInput): string {
  const { thread, runs, turnItems, messages, plans, checkpoints } = input;
  const part = thread.rolledOverFrom?.part ?? 1;
  const nextPart = part + 1;
  const boundary = contextBoundaryOrdinal({ runs, turnItems });
  const activeRunIds = new Set(
    runs
      .filter(
        (run) =>
          run.ordinal >= boundary &&
          run.status !== "rolled_back" &&
          !cancelledBeforeStart(run) &&
          !isScheduledFreshRun(run, turnItems),
      )
      .map((run) => run.id),
  );
  const lines: Array<string> = [
    `Session rolled over from thread ${thread.id} (Part ${part}) -> Part ${nextPart}.`,
  ];

  const firstUserMessage =
    messages.find(
      (message) =>
        message.role === "user" &&
        message.text.trim().length > 0 &&
        (message.runId === null || activeRunIds.size === 0 || activeRunIds.has(message.runId)),
    ) ?? messages.find((message) => message.role === "user" && message.text.trim().length > 0);
  const goalDetail = firstUserMessage
    ? `${snippet(thread.title, 100)}: ${snippet(firstUserMessage.text, 180)}`
    : snippet(thread.title, 140);
  lines.push(`Goal: ${goalDetail}`);

  const workspaceParts: Array<string> = [];
  if (thread.branch !== null) workspaceParts.push(`branch=${thread.branch}`);
  if (thread.worktreePath !== null) workspaceParts.push(`worktree=${thread.worktreePath}`);
  if (thread.pullRequests && thread.pullRequests.length > 0) {
    const prList = thread.pullRequests
      .slice(0, 3)
      .map((pr) => `#${pr.number}`)
      .join(", ");
    workspaceParts.push(`PRs=${prList}`);
  }
  if (thread.issues && thread.issues.length > 0) {
    const issueList = thread.issues
      .slice(0, 3)
      .map((issue) => issue.key)
      .join(", ");
    workspaceParts.push(`issues=${issueList}`);
  }
  if (workspaceParts.length > 0) {
    lines.push(`Workspace: ${workspaceParts.join(" | ")}`);
  }

  const latestPlan = plans.at(-1);
  if (latestPlan !== undefined) {
    if (latestPlan.kind === "todo_list") {
      const doneSteps = latestPlan.steps.filter((step) => step.status === "completed");
      const openSteps = latestPlan.steps.filter((step) => step.status !== "completed");
      if (doneSteps.length > 0) {
        lines.push(
          `Completed (${doneSteps.length}/${latestPlan.steps.length}): ${doneSteps
            .slice(-3)
            .map((step) => snippet(step.text, 80))
            .join("; ")}`,
        );
      }
      if (openSteps.length > 0) {
        lines.push(
          `Open items: ${openSteps
            .slice(0, 3)
            .map((step) => snippet(step.text, 80))
            .join("; ")}`,
        );
      }
    } else {
      const heading =
        latestPlan.markdown
          .split(/\r?\n/)
          .find((line) => line.trim().length > 0)
          ?.replace(/^#+\s*/, "") ?? "proposed plan";
      lines.push(`Plan: ${snippet(heading, 120)}`);
    }
  }

  const activeMessages = messages.filter(
    (message) =>
      (message.role === "user" || message.role === "assistant") &&
      message.text.trim().length > 0 &&
      (message.runId === null || activeRunIds.size === 0 || activeRunIds.has(message.runId)),
  );
  const recentAssistant = activeMessages
    .filter((message) => message.role === "assistant")
    .slice(-2);
  if (recentAssistant.length > 0) {
    lines.push("Recent outcomes:");
    for (const message of recentAssistant) {
      lines.push(`- ${snippet(message.text, 180)}`);
    }
  }
  const latestUser = activeMessages.findLast((message) => message.role === "user");
  if (latestUser !== undefined && latestUser.id !== firstUserMessage?.id) {
    lines.push(`Latest request: ${snippet(latestUser.text, 160)}`);
  }

  const latestCheckpoint = checkpoints.findLast(
    (checkpoint) => checkpoint.status === "ready" && checkpoint.files.length > 0,
  );
  if (latestCheckpoint !== undefined) {
    const filePaths = latestCheckpoint.files.slice(0, 8).map((file) => file.path);
    const suffix =
      latestCheckpoint.files.length > filePaths.length
        ? ` (+${latestCheckpoint.files.length - filePaths.length} more)`
        : "";
    lines.push(`Touched files: ${filePaths.join(", ")}${suffix}`);
  }

  lines.push(
    `To inspect earlier conversation details, call t3_thread_read({ threadId: "${thread.id}", view: "activity" }).`,
  );
  return lines.join("\n");
}

const releaseUnusedClaims = Effect.fn("SessionRolloverService.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      return path ? [path, extractedTextPath(path)] : [];
    }),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

const resolveActiveRolloverSuccessor = Effect.fn(
  "SessionRolloverService.resolveActiveRolloverSuccessor",
)(function* (startThreadId: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const seen = new Set<ThreadId>([startThreadId]);
  let currentId: ThreadId | undefined = startThreadId;
  let activeSuccessor: ThreadId | null = null;
  while (currentId !== undefined) {
    const shell: OrchestrationV2ThreadShell | null = yield* threads
      .getThreadShell(currentId)
      .pipe(Effect.orElseSucceed(() => null));
    const nextId: ThreadId | undefined = shell?.rolledOverTo?.threadId;
    if (nextId === undefined || seen.has(nextId)) break;
    seen.add(nextId);
    const nextShell: OrchestrationV2ThreadShell | null = yield* threads
      .getThreadShell(nextId)
      .pipe(Effect.orElseSucceed(() => null));
    if (nextShell === null || nextShell.deletedAt !== null || nextShell.archivedAt !== null) {
      break;
    }
    if (nextShell.settledOverride !== "settled" && nextShell.settledAt === null) {
      activeSuccessor = nextShell.id;
    }
    currentId = nextShell.id;
  }
  return activeSuccessor;
});

export const tryRolloverOnMessageDispatch = Effect.fn(
  "SessionRolloverService.tryRolloverOnMessageDispatch",
)(function* (
  command: RolloverMessageDispatchCommand,
  _sender: { readonly managesProviders: boolean },
) {
  // Fast path before locking or reading receipts: skip ineligible commands immediately.
  if (!isRolloverEligibleCommand(command)) {
    return null;
  }

  const threads = yield* ThreadManagement.ThreadManagementService;
  const { newThreadId, rolloverCommandId } = deriveRolloverIds(command.threadId, command.commandId);
  const forwardCommandId = CommandId.make(`rollover-forward:${command.commandId}`);

  // Fast path when rollover is disabled and this thread was neither rolled over nor has a replay target.
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
  const quickShell = yield* threads
    .getThreadShell(command.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (
    (settings === null || !settings.sessionRolloverEnabled) &&
    quickShell?.rolledOverTo === undefined
  ) {
    const existingTarget = yield* threads
      .getThreadShell(newThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (existingTarget === null || existingTarget.deletedAt !== null) {
      return null;
    }
  }

  return yield* withSourceThreadLock(
    command.threadId,
    Effect.gen(function* () {
      // Receipts decide retries before any eligibility or settings check.
      if (yield* threads.hasReceipt(command.commandId)) {
        return null;
      }

      // Only replay rollover creation when the target thread actually exists; a rejected
      // rollover receipt must never poison retries or settle the source thread.
      const existingTarget = yield* threads
        .getThreadShell(newThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (existingTarget !== null && existingTarget.deletedAt === null) {
        const replayed = yield* threads.dispatch({
          type: "thread.create",
          commandId: rolloverCommandId,
          threadId: newThreadId,
          projectId: existingTarget.projectId,
          title: existingTarget.title,
          modelSelection: existingTarget.modelSelection,
          runtimeMode: existingTarget.runtimeMode,
          interactionMode: existingTarget.interactionMode,
          branch: existingTarget.branch,
          worktreePath: existingTarget.worktreePath,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
        });
        return {
          ...replayed,
          rolledOverToThreadId: newThreadId,
        } satisfies RolloverDispatchResult;
      }

      // If this thread already rolled over to an active successor, forward fast follow-up sends
      // (or retries of forwarded sends) to the successor instead of running concurrently on the old thread.
      const activeSuccessorId = yield* resolveActiveRolloverSuccessor(command.threadId);
      if (activeSuccessorId !== null) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: activeSuccessorId,
          attachments: command.attachments,
        }).pipe(Effect.result);
        if (claimed._tag === "Failure") {
          if (yield* threads.hasReceipt(forwardCommandId)) {
            const replayed = yield* threads.dispatch({
              ...command,
              commandId: forwardCommandId,
              threadId: activeSuccessorId,
              dispatchMode: { type: "queue_after_active" },
            });
            return {
              ...replayed,
              rolledOverToThreadId: activeSuccessorId,
            } satisfies RolloverDispatchResult;
          }
          return yield* claimed.failure;
        }
        const remappedContext = command.context
          ? remapComposerContextAttachments(
              command.context,
              command.attachments,
              claimed.success.attachments,
            )
          : undefined;
        const forwarded = yield* threads
          .dispatch({
            ...command,
            commandId: forwardCommandId,
            threadId: activeSuccessorId,
            attachments: claimed.success.attachments,
            ...(remappedContext === undefined ? {} : { context: remappedContext }),
            dispatchMode: { type: "queue_after_active" },
          })
          .pipe(
            Effect.tap((result) =>
              releaseUnusedClaims(
                claimed.success.claimedPaths,
                result.storedEvents.flatMap(({ event }) =>
                  event.type === "message.updated" ? event.payload.attachments : [],
                ),
              ),
            ),
            Effect.tapError((error) =>
              dispatchWasNotAccepted(error)
                ? AttachmentClaims.releaseClaimedAttachments(claimed.success.claimedPaths)
                : Effect.void,
            ),
          );
        return {
          ...forwarded,
          rolledOverToThreadId: activeSuccessorId,
        } satisfies RolloverDispatchResult;
      }

      // If a previous attempt for this exact commandId was rejected at rollover create,
      // fall straight through to normal dispatch on the source thread.
      if (yield* threads.hasReceipt(rolloverCommandId)) {
        return null;
      }

      if (settings === null || !settings.sessionRolloverEnabled) {
        return null;
      }

      // Lightweight shell + count check before loading full messages/plans/checkpoints or scheduled tasks.
      const countRecords = yield* threads
        .getThreadRecords(command.threadId, ["runs", "turnItems"])
        .pipe(Effect.orElseSucceed(() => null));
      if (countRecords === null) {
        return null;
      }
      const metrics = countRolloverMetrics({
        runs: countRecords.runs,
        turnItems: countRecords.turnItems,
        messages: [],
      });
      if (
        metrics.runCount < settings.sessionRolloverRunThreshold &&
        metrics.compactionCount < settings.sessionRolloverCompactionThreshold
      ) {
        return null;
      }

      const records = yield* threads
        .getThreadRecords(command.threadId, [
          "runs",
          "turnItems",
          "messages",
          "runtimeRequests",
          "subagents",
          "plans",
          "checkpoints",
          "providerThreads",
        ])
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null) {
        return null;
      }

      const source = records.thread;
      const modelSelection = command.modelSelection ?? source.modelSelection;
      if (
        !resolveProjectProviderInstanceEnabled(
          settings,
          source.projectId,
          modelSelection.instanceId,
        )
      ) {
        return null;
      }

      const nowMs = yield* Clock.currentTimeMillis;
      if (!isRolloverEligibleThread(records, nowMs)) {
        return null;
      }

      const scheduledTasksOption = yield* Effect.serviceOption(ScheduledTasks.ScheduledTaskService);
      if (Option.isSome(scheduledTasksOption)) {
        const taskList = yield* scheduledTasksOption.value
          .list()
          .pipe(Effect.orElseSucceed(() => null));
        if (
          taskList?.tasks.some(
            (task) =>
              task.enabled && task.threadId === source.id && task.threadMode !== "new_thread",
          )
        ) {
          return null;
        }
      }

      if (source.worktreePath !== null) {
        const fileSystem = yield* FileSystem.FileSystem;
        const exists = yield* fileSystem
          .exists(source.worktreePath)
          .pipe(Effect.orElseSucceed(() => false));
        if (!exists) {
          return null;
        }
      }

      const claimed = yield* AttachmentClaims.claimPendingAttachments({
        threadId: newThreadId,
        attachments: command.attachments,
      });

      const currentPart = source.rolledOverFrom?.part;
      const nextPart = PositiveInt.make((currentPart ?? 1) + 1);
      const nextTitle = nextRolloverTitle(source.title, currentPart);
      const brief = TrimmedNonEmptyString.make(buildDeterministicRolloverBrief(records));
      const expectedLatestRunId =
        records.runs.reduce<OrchestrationV2Run | undefined>(
          (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
          undefined,
        )?.id ?? null;

      const remappedContext = command.context
        ? remapComposerContextAttachments(command.context, command.attachments, claimed.attachments)
        : undefined;

      const createOutcome = yield* threads
        .dispatch({
          type: "thread.create",
          commandId: rolloverCommandId,
          threadId: newThreadId,
          projectId: source.projectId,
          title: nextTitle,
          titleRenamed: true,
          modelSelection,
          runtimeMode: source.runtimeMode,
          interactionMode: source.interactionMode,
          branch: source.branch,
          worktreePath: source.worktreePath,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          rollover: {
            sourceThreadId: source.id,
            expectedLatestRunId,
            part: nextPart,
            brief,
          },
          initialMessage: {
            messageId: command.messageId,
            text: command.text,
            attachments: claimed.attachments,
            ...(remappedContext === undefined ? {} : { context: remappedContext }),
          },
        })
        .pipe(Effect.result);

      if (createOutcome._tag === "Failure") {
        if (dispatchWasNotAccepted(createOutcome.failure)) {
          yield* AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
          return null;
        }
        return yield* createOutcome.failure;
      }

      yield* releaseUnusedClaims(
        claimed.claimedPaths,
        createOutcome.success.storedEvents.flatMap(({ event }) =>
          event.type === "message.updated" ? event.payload.attachments : [],
        ),
      );

      return {
        ...createOutcome.success,
        rolledOverToThreadId: newThreadId,
      } satisfies RolloverDispatchResult;
    }),
  );
});
