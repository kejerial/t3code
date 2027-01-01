import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as HistoryArchive from "./HistoryArchive.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const decodeTurnItemJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

const makeTestLayer = () => {
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "history-archive-" });
  const database = SqlitePersistence.layerMemory;
  const eventStore = EventStore.layer.pipe(Layer.provideMerge(database));
  const projectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(database),
  );
  const stores = Layer.mergeAll(database, eventStore, projectionStore);
  return Layer.mergeAll(
    stores,
    config,
    EventSink.layer.pipe(Layer.provide(stores)),
    HistoryArchive.layer.pipe(
      Layer.provide(database),
      Layer.provide(config),
      Layer.provide(NodeServices.layer),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
};

function makeThread(
  threadId: ThreadId,
  projectId: ProjectId,
  at: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId,
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/archive-test",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeMessageEvent(
  eventId: string,
  threadId: ThreadId,
  messageId: string,
  role: "user" | "assistant",
  text: string,
  at: DateTime.Utc,
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(eventId),
    type: "message.updated",
    threadId,
    providerInstanceId,
    occurredAt: at,
    payload: {
      createdBy: role === "user" ? "user" : "agent",
      creationSource: role === "user" ? "web" : "provider",
      id: MessageId.make(messageId),
      threadId,
      runId: null,
      nodeId: null,
      role,
      text,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    },
  };
}

function makeTurnItemEvent(
  eventId: string,
  threadId: ThreadId,
  item: OrchestrationV2TurnItem,
  at: DateTime.Utc,
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    providerInstanceId,
    occurredAt: at,
    payload: item,
  };
}

it.effect(
  "distills aged settled and archived threads into a searchable cold archive, compacts bulky hot turn items, and preserves active, recent, and live-forked threads",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const archive = yield* HistoryArchive.HistoryArchive;

      const now = DateTime.makeUnsafe("2026-12-15T12:00:00.000Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(now));
      const oldAt = DateTime.subtractDuration(now, Duration.days(30));
      const recentAt = DateTime.subtractDuration(now, Duration.days(3));
      const projectId = ProjectId.make("project:archive");

      const oldSettledId = ThreadId.make("thread:old-settled");
      const oldArchivedId = ThreadId.make("thread:old-archived");
      const recentSettledId = ThreadId.make("thread:recent-settled");
      const activeId = ThreadId.make("thread:active");
      const forkSourceId = ThreadId.make("thread:fork-source");
      const activeForkId = ThreadId.make("thread:active-fork");

      const hugeCommandOutput = "stdout-line\n".repeat(4000);
      const hugeDiff = "+added line\n-removed line\n".repeat(1200);
      const hugeToolOutput = { dump: "x".repeat(40_000) };
      const hugeReasoning = `**Planning compaction**\n${"detailed reasoning ".repeat(150)}`;

      const bulkyItems = (threadId: ThreadId, at: DateTime.Utc): Array<OrchestrationV2TurnItem> => {
        const base = (key: string, ordinal: number, title: string | null) => ({
          id: TurnItemId.make(`${threadId}:${key}`),
          threadId,
          runId: RunId.make(`${threadId}:run:1`),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed" as const,
          title,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        });
        return [
          {
            ...base("cmd", 1, "Run unit tests"),
            type: "command_execution",
            input: "vp test run apps/server/src/persistence/HistoryArchive.test.ts",
            output: hugeCommandOutput,
            exitCode: 0,
          },
          {
            ...base("file", 2, "Edit database maintenance"),
            type: "file_change",
            fileName: "apps/server/src/persistence/DatabaseMaintenance.ts",
            additions: 15,
            deletions: 2,
            diffStr: hugeDiff,
            oldStr: "old".repeat(5000),
            newStr: "new".repeat(5000),
          },
          {
            ...base("tool", 3, "Fetch telemetry"),
            type: "dynamic_tool",
            toolName: "mcp_query_metrics",
            input: { query: "SELECT * FROM metrics", blob: "y".repeat(20_000) },
            output: hugeToolOutput,
          },
          {
            ...base("reason", 4, null),
            type: "reasoning",
            text: hugeReasoning,
            streaming: false,
          },
          {
            ...base("search", 5, "Search files"),
            type: "file_search",
            pattern: "*.sqlite",
            results: Array.from({ length: 100 }, (_, index) => ({
              fileName: `src/file-${index}.ts`,
            })),
          },
        ];
      };

      const seedThread = (
        thread: OrchestrationV2AppThread,
        prompt: string,
        reply: string,
        at: DateTime.Utc,
      ) =>
        sink.write({
          events: [
            {
              id: EventId.make(`ev:${thread.id}:created`),
              type: "thread.created",
              threadId: thread.id,
              providerInstanceId,
              occurredAt: at,
              payload: thread,
            },
            makeMessageEvent(
              `ev:${thread.id}:m1`,
              thread.id,
              `${thread.id}:m1`,
              "user",
              prompt,
              at,
            ),
            makeMessageEvent(
              `ev:${thread.id}:m2`,
              thread.id,
              `${thread.id}:m2`,
              "assistant",
              reply,
              at,
            ),
            ...bulkyItems(thread.id, at).map((item, idx) =>
              makeTurnItemEvent(`ev:${thread.id}:item:${idx}`, thread.id, item, at),
            ),
          ],
        });

      yield* seedThread(
        makeThread(oldSettledId, projectId, oldAt, {
          title: "Fix preview memory leak",
          branch: "fix/preview-leak",
          settledOverride: "settled",
          settledAt: oldAt,
        }),
        "Investigate why preview tabs use 5 GB of RAM after settling a thread",
        "Wired preview cleanup into thread settlement so background renderers close immediately.",
        oldAt,
      );

      yield* seedThread(
        makeThread(oldArchivedId, projectId, oldAt, {
          title: "Audit stale worktrees",
          branch: "chore/worktree-audit",
          archivedAt: oldAt,
        }),
        "Check which Nara worktrees already landed in staging",
        "Found 16 landed branches and kept the unmerged pagination fix untouched.",
        oldAt,
      );

      yield* seedThread(
        makeThread(recentSettledId, projectId, recentAt, {
          title: "Recent settled thread",
          settledOverride: "settled",
          settledAt: recentAt,
        }),
        "Recent prompt",
        "Recent answer",
        recentAt,
      );

      yield* seedThread(
        makeThread(activeId, projectId, oldAt, { title: "Long-lived active thread" }),
        "Still active prompt",
        "Still active answer",
        oldAt,
      );

      yield* seedThread(
        makeThread(forkSourceId, projectId, oldAt, {
          title: "Old settled fork source",
          settledOverride: "settled",
          settledAt: oldAt,
        }),
        "Original forked prompt",
        "Original forked answer",
        oldAt,
      );

      yield* sink.write({
        events: [
          {
            id: EventId.make("ev:active-fork:created"),
            type: "thread.created",
            threadId: activeForkId,
            providerInstanceId,
            occurredAt: recentAt,
            payload: makeThread(activeForkId, projectId, recentAt, {
              title: "Active fork keeping source hot",
              forkedFrom: {
                type: "run",
                threadId: forkSourceId,
                runId: RunId.make(`${forkSourceId}:run:1`),
              },
            }),
          },
        ],
      });

      const firstPass = yield* archive.distillAndCompact({ retentionDays: 14 });
      assert.equal(firstPass.distilledThreadCount, 2);
      assert.equal(firstPass.compactedThreadCount, 2);
      assert.equal(firstPass.compactedItemCount, 10);
      assert.isAbove(firstPass.savedBytes, 150_000);

      // Every compacted hot turn item still decodes cleanly through the wire/storage schema.
      const compactedRows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${oldSettledId}
        ORDER BY ordinal ASC
      `;
      assert.lengthOf(compactedRows, 5);
      const decodedCompacted = compactedRows.map((row) => decodeTurnItemJson(row.payload_json));
      const cmdItem = decodedCompacted.find((item) => item.type === "command_execution");
      assert.isDefined(cmdItem);
      assert.isUndefined(cmdItem.output);
      assert.isTrue(cmdItem.outputOmitted);
      const fileItem = decodedCompacted.find((item) => item.type === "file_change");
      assert.isDefined(fileItem);
      assert.isUndefined(fileItem.diffStr);
      assert.equal(fileItem.additions, 15);
      const searchItem = decodedCompacted.find((item) => item.type === "file_search");
      assert.isDefined(searchItem);
      assert.isUndefined(searchItem.results);

      // Active, recent settled, and live-forked source threads keep their full hot outputs intact.
      for (const keptId of [recentSettledId, activeId, forkSourceId]) {
        const keptRows = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${keptId} AND type = 'command_execution'
        `;
        const keptCmd = decodeTurnItemJson(keptRows[0]!.payload_json);
        assert.equal(keptCmd.type, "command_execution");
        if (keptCmd.type === "command_execution") {
          assert.equal(keptCmd.output, hugeCommandOutput);
        }
      }

      // Cold archive FTS5 search finds distilled threads by prompt, reply, title, or branch.
      const previewHits = yield* archive.search({ query: "preview renderers" });
      assert.lengthOf(previewHits, 1);
      assert.equal(previewHits[0]?.threadId, oldSettledId);
      assert.equal(previewHits[0]?.lifecycleState, "settled");
      assert.equal(previewHits[0]?.messageCount, 2);
      assert.equal(previewHits[0]?.toolCallCount, 4);

      const archivedOnly = yield* archive.search({ lifecycleState: "archived" });
      assert.lengthOf(archivedOnly, 1);
      assert.equal(archivedOnly[0]?.threadId, oldArchivedId);

      // Reading a distilled thread returns full messages + compact bounded tool summaries.
      const detail = yield* archive.readThread({ threadId: oldSettledId });
      assert.isTrue(Option.isSome(detail));
      if (Option.isSome(detail)) {
        assert.lengthOf(detail.value.messages, 2);
        assert.include(detail.value.messages[0]!.text, "5 GB of RAM");
        assert.include(detail.value.messages[1]!.text, "background renderers close immediately");
        assert.lengthOf(detail.value.toolSummaries, 4);
        assert.isTrue(detail.value.toolSummaries.every((tool) => tool.summary.length <= 400));
      }

      const stats = yield* archive.stats();
      assert.equal(stats.threadCount, 2);
      assert.equal(stats.messageCount, 4);
      assert.equal(stats.hotCompactedThreadCount, 2);
      assert.isAbove(stats.archiveBytes, 0);

      // Re-running is idempotent: already distilled and compacted threads are skipped.
      const secondPass = yield* archive.distillAndCompact({ retentionDays: 14 });
      assert.equal(secondPass.distilledThreadCount, 0);
      assert.equal(secondPass.compactedThreadCount, 0);
      assert.equal(secondPass.compactedItemCount, 0);
      assert.equal(secondPass.savedBytes, 0);
    }).pipe(Effect.provide(makeTestLayer())),
);
