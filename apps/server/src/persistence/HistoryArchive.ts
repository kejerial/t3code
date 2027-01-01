import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";

import * as ServerConfig from "../config.ts";
import { projectTurnItemForWire } from "../orchestration-v2/WireProjection.ts";

const DEFAULT_HOT_RETENTION_DAYS = 14;
const COMPACT_BATCH_SIZE = 50;
const MAX_COMMAND_INPUT_CHARS = 2000;
const MAX_TOOL_SUMMARY_CHARS = 400;
const MAX_THREAD_PREVIEW_CHARS = 600;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;

export class HistoryArchiveError extends Schema.TaggedError<HistoryArchiveError>()(
  "HistoryArchiveError",
  {
    operation: Schema.String,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `History archive operation failed (${this.operation}).`;
  }
}

export type ArchivedLifecycleState = "settled" | "archived";

export interface DistillAndCompactOptions {
  readonly retentionDays?: number;
  readonly maxThreads?: number;
  readonly betweenPages?: Effect.Effect<void>;
}

export interface DistillAndCompactResult {
  readonly distilledThreadCount: number;
  readonly compactedThreadCount: number;
  readonly compactedItemCount: number;
  readonly savedBytes: number;
}

export interface HistoryArchiveSearchInput {
  readonly query?: string;
  readonly projectId?: string;
  readonly branch?: string;
  readonly lifecycleState?: ArchivedLifecycleState;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
}

export interface ArchivedThreadSummary {
  readonly threadId: string;
  readonly projectId: string;
  readonly projectTitle: string | null;
  readonly workspaceRoot: string | null;
  readonly title: string;
  readonly branch: string | null;
  readonly lifecycleState: ArchivedLifecycleState;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt: string | null;
  readonly archivedAt: string | null;
  readonly runCount: number;
  readonly messageCount: number;
  readonly toolCallCount: number;
  readonly errorCount: number;
  readonly firstUserPrompt: string;
  readonly finalAssistantMessage: string;
  readonly distilledAt: string;
  readonly hotCompactedAt: string | null;
  readonly snippet: string | null;
}

export interface ArchivedMessage {
  readonly messageId: string;
  readonly ordinal: number;
  readonly role: string;
  readonly createdAt: string;
  readonly text: string;
}

export interface ArchivedToolSummary {
  readonly itemId: string;
  readonly ordinal: number;
  readonly runId: string | null;
  readonly type: string;
  readonly toolName: string | null;
  readonly status: string;
  readonly title: string | null;
  readonly summary: string;
}

export interface ArchivedThreadDetail {
  readonly thread: ArchivedThreadSummary;
  readonly messages: ReadonlyArray<ArchivedMessage>;
  readonly toolSummaries: ReadonlyArray<ArchivedToolSummary>;
}

export interface HistoryArchiveStats {
  readonly archivePath: string;
  readonly archiveBytes: number;
  readonly threadCount: number;
  readonly messageCount: number;
  readonly toolSummaryCount: number;
  readonly hotCompactedThreadCount: number;
}

export class HistoryArchive extends Context.Service<
  HistoryArchive,
  {
    readonly distillAndCompact: (
      options?: DistillAndCompactOptions,
    ) => Effect.Effect<DistillAndCompactResult, HistoryArchiveError>;
    readonly search: (
      input?: HistoryArchiveSearchInput,
    ) => Effect.Effect<ReadonlyArray<ArchivedThreadSummary>, HistoryArchiveError>;
    readonly readThread: (input: {
      readonly threadId: string;
      readonly includeTools?: boolean;
      readonly messageLimit?: number;
    }) => Effect.Effect<Option.Option<ArchivedThreadDetail>, HistoryArchiveError>;
    readonly stats: () => Effect.Effect<HistoryArchiveStats, HistoryArchiveError>;
  }
>()("t3/persistence/HistoryArchive") {}

const decodeTurnItemJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const encodeTurnItemJson = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

function boundedPreview(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${graphemePrefix(normalized, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function unknownPreview(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return boundedPreview(value, maxChars);
  try {
    return boundedPreview(JSON.stringify(value) ?? "", maxChars);
  } catch {
    return "";
  }
}

/**
 * Compacts bulky raw tool/reasoning bodies on an aged settled/archived turn item while keeping it
 * 100% schema-valid so viewing the thread later still renders prompts, replies, and tool metadata.
 */
function compactTurnItemForColdStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  const wireCompacted = projectTurnItemForWire(item, { compactItemBodies: true });
  switch (wireCompacted.type) {
    case "command_execution": {
      if (wireCompacted.input.length <= MAX_COMMAND_INPUT_CHARS) return wireCompacted;
      return {
        ...wireCompacted,
        input: `${graphemePrefix(wireCompacted.input, MAX_COMMAND_INPUT_CHARS - 1)}…`,
      };
    }
    case "file_change": {
      if (wireCompacted.changes === undefined) return wireCompacted;
      const { changes: _changes, ...rest } = wireCompacted;
      return rest;
    }
    case "file_search": {
      if (wireCompacted.results === undefined) return wireCompacted;
      const { results: _results, ...rest } = wireCompacted;
      return rest;
    }
    case "web_search": {
      if (wireCompacted.results === undefined) return wireCompacted;
      const { results: _results, ...rest } = wireCompacted;
      return rest;
    }
    default:
      return wireCompacted;
  }
}

interface DistilledToolSummaryRow {
  readonly itemId: string;
  readonly ordinal: number;
  readonly runId: string | null;
  readonly type: string;
  readonly toolName: string | null;
  readonly status: string;
  readonly title: string | null;
  readonly summary: string;
}

function summarizeTurnItemForArchive(
  item: OrchestrationV2TurnItem,
  ordinal: number,
): DistilledToolSummaryRow | null {
  const base = {
    itemId: item.id,
    ordinal,
    runId: item.runId,
    type: item.type,
    status: item.status,
    title: item.title,
  };
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "notification":
    case "checkpoint":
    case "run_interrupt_request":
    case "run_interrupt_result":
      return null;
    case "command_execution": {
      const exitSuffix = item.exitCode !== undefined ? ` (exit ${item.exitCode})` : "";
      return {
        ...base,
        toolName: "command_execution",
        summary: boundedPreview(`${item.input}${exitSuffix}`, MAX_TOOL_SUMMARY_CHARS),
      };
    }
    case "file_change": {
      const stats =
        item.additions !== undefined || item.deletions !== undefined
          ? ` (+${item.additions ?? 0}/-${item.deletions ?? 0})`
          : "";
      return {
        ...base,
        toolName: "file_change",
        summary: boundedPreview(`${item.fileName}${stats}`, MAX_TOOL_SUMMARY_CHARS),
      };
    }
    case "dynamic_tool": {
      const inputText = unknownPreview(item.input, 180);
      const outputText = unknownPreview(item.output, 180);
      const parts = [
        item.toolName ?? "tool",
        inputText ? `in: ${inputText}` : "",
        outputText ? `out: ${outputText}` : "",
      ].filter(Boolean);
      return {
        ...base,
        toolName: item.toolName,
        summary: boundedPreview(parts.join(" | "), MAX_TOOL_SUMMARY_CHARS),
      };
    }
    case "file_search":
      return {
        ...base,
        toolName: "file_search",
        summary: boundedPreview(
          item.pattern ?? item.title ?? "file search",
          MAX_TOOL_SUMMARY_CHARS,
        ),
      };
    case "web_search":
      return {
        ...base,
        toolName: "web_search",
        summary: boundedPreview(
          item.patterns?.join(", ") ?? item.title ?? "web search",
          MAX_TOOL_SUMMARY_CHARS,
        ),
      };
    case "subagent": {
      const detail = item.result?.trim() || item.prompt;
      return {
        ...base,
        toolName: "subagent",
        summary: boundedPreview(
          `${item.title ? `${item.title}: ` : ""}${detail}`,
          MAX_TOOL_SUMMARY_CHARS,
        ),
      };
    }
    case "error":
      return {
        ...base,
        toolName: null,
        summary: boundedPreview(item.failure.message, MAX_TOOL_SUMMARY_CHARS),
      };
    case "proposed_plan":
      return {
        ...base,
        toolName: null,
        summary: boundedPreview(item.markdown, MAX_TOOL_SUMMARY_CHARS),
      };
    case "compaction":
      return {
        ...base,
        toolName: null,
        summary: boundedPreview(item.summary ?? "context compaction", MAX_TOOL_SUMMARY_CHARS),
      };
    case "handoff":
      return {
        ...base,
        toolName: null,
        summary: boundedPreview(item.summary ?? item.strategy, MAX_TOOL_SUMMARY_CHARS),
      };
    default:
      return item.title
        ? {
            ...base,
            toolName: null,
            summary: boundedPreview(item.title, MAX_TOOL_SUMMARY_CHARS),
          }
        : null;
  }
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/u)
    .map((token) => token.replaceAll('"', "").trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token}"`).join(" AND ");
}

function initializeArchiveSchema(db: NodeSqlite.DatabaseSync): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS archived_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      project_title TEXT,
      workspace_root TEXT,
      title TEXT NOT NULL,
      branch TEXT,
      lifecycle_state TEXT NOT NULL,
      provider_instance_id TEXT,
      model TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT,
      archived_at TEXT,
      run_count INTEGER NOT NULL,
      message_count INTEGER NOT NULL,
      tool_call_count INTEGER NOT NULL,
      error_count INTEGER NOT NULL,
      first_user_prompt TEXT NOT NULL,
      final_assistant_message TEXT NOT NULL,
      source_updated_at TEXT NOT NULL,
      distilled_at TEXT NOT NULL,
      hot_compacted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_archived_threads_updated_at
      ON archived_threads (updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_archived_threads_project
      ON archived_threads (project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_archived_threads_lifecycle
      ON archived_threads (lifecycle_state, updated_at DESC);

    CREATE TABLE IF NOT EXISTS archived_messages (
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (thread_id, message_id),
      FOREIGN KEY (thread_id) REFERENCES archived_threads (thread_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_archived_messages_thread_ordinal
      ON archived_messages (thread_id, ordinal);

    CREATE TABLE IF NOT EXISTS archived_tool_summaries (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      run_id TEXT,
      type TEXT NOT NULL,
      tool_name TEXT,
      status TEXT NOT NULL,
      title TEXT,
      summary TEXT NOT NULL,
      PRIMARY KEY (thread_id, item_id),
      FOREIGN KEY (thread_id) REFERENCES archived_threads (thread_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_archived_tool_summaries_thread_ordinal
      ON archived_tool_summaries (thread_id, ordinal);

    CREATE VIRTUAL TABLE IF NOT EXISTS archived_threads_fts USING fts5(
      thread_id UNINDEXED,
      title,
      project_title,
      branch,
      first_user_prompt,
      final_assistant_message
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS archived_messages_fts USING fts5(
      thread_id UNINDEXED,
      message_id UNINDEXED,
      role UNINDEXED,
      text
    );
  `);
}

interface HotCandidateThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly project_title: string | null;
  readonly workspace_root: string | null;
  readonly title: string;
  readonly provider_instance_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly archived_at: string | null;
  readonly payload_json: string;
  readonly run_count: number;
}

interface HotMessageRow {
  readonly message_id: string;
  readonly role: string;
  readonly created_at: string;
  readonly payload_json: string;
  readonly search_text: string | null;
}

interface HotTurnItemRow {
  readonly turn_item_id: string;
  readonly ordinal: number;
  readonly payload_json: string;
}

interface ArchiveThreadDbRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly project_title: string | null;
  readonly workspace_root: string | null;
  readonly title: string;
  readonly branch: string | null;
  readonly lifecycle_state: ArchivedLifecycleState;
  readonly provider_instance_id: string | null;
  readonly model: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly settled_at: string | null;
  readonly archived_at: string | null;
  readonly run_count: number;
  readonly message_count: number;
  readonly tool_call_count: number;
  readonly error_count: number;
  readonly first_user_prompt: string;
  readonly final_assistant_message: string;
  readonly distilled_at: string;
  readonly hot_compacted_at: string | null;
  readonly snippet?: string | null;
}

function mapThreadSummaryRow(row: ArchiveThreadDbRow): ArchivedThreadSummary {
  return {
    threadId: row.thread_id,
    projectId: row.project_id,
    projectTitle: row.project_title,
    workspaceRoot: row.workspace_root,
    title: row.title,
    branch: row.branch,
    lifecycleState: row.lifecycle_state,
    providerInstanceId: row.provider_instance_id,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
    archivedAt: row.archived_at,
    runCount: row.run_count,
    messageCount: row.message_count,
    toolCallCount: row.tool_call_count,
    errorCount: row.error_count,
    firstUserPrompt: row.first_user_prompt,
    finalAssistantMessage: row.final_assistant_message,
    distilledAt: row.distilled_at,
    hotCompactedAt: row.hot_compacted_at,
    snippet: row.snippet ?? null,
  };
}

function extractMessageText(row: HotMessageRow): string {
  if (row.search_text !== null && row.search_text.length > 0) return row.search_text;
  try {
    const parsed = JSON.parse(row.payload_json) as { readonly text?: unknown };
    return typeof parsed.text === "string" ? parsed.text : "";
  } catch {
    return "";
  }
}

function extractThreadPayloadFields(payloadJson: string): {
  readonly branch: string | null;
  readonly model: string | null;
  readonly settledAt: string | null;
} {
  try {
    const parsed = JSON.parse(payloadJson) as {
      readonly branch?: unknown;
      readonly modelSelection?: { readonly model?: unknown };
      readonly settledAt?: unknown;
    };
    return {
      branch: typeof parsed.branch === "string" ? parsed.branch : null,
      model: typeof parsed.modelSelection?.model === "string" ? parsed.modelSelection.model : null,
      settledAt: typeof parsed.settledAt === "string" ? parsed.settledAt : null,
    };
  } catch {
    return { branch: null, model: null, settledAt: null };
  }
}

export const makeHistoryArchive = Effect.fn("HistoryArchive.make")(function* (
  archiveDbPath: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let archiveDb: NodeSqlite.DatabaseSync | null = null;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      archiveDb?.close();
      archiveDb = null;
    }),
  );

  // Lazily opens the cold archive file so empty/dev workspaces don't create unused databases.
  const openArchiveDb = Effect.fnUntraced(function* (operation: string) {
    if (archiveDb !== null) return archiveDb;
    yield* fs
      .makeDirectory(path.dirname(archiveDbPath), { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new HistoryArchiveError({ operation, path: archiveDbPath, cause }),
        ),
      );
    return yield* Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(archiveDbPath);
        initializeArchiveSchema(db);
        archiveDb = db;
        return db;
      },
      catch: (cause) => new HistoryArchiveError({ operation, path: archiveDbPath, cause }),
    });
  });

  const findEligibleHotThreads = Effect.fnUntraced(function* (
    cutoffIso: string,
    maxThreads: number | undefined,
  ) {
    const limitClause =
      maxThreads !== undefined && maxThreads > 0 ? sql`LIMIT ${maxThreads}` : sql``;
    return yield* sql<HotCandidateThreadRow>`
        WITH RECURSIVE hot_roots(thread_id) AS (
          SELECT thread_id
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND (
              (archived_at IS NULL AND COALESCE(json_extract(payload_json, '$.settledOverride'), '') <> 'settled')
              OR updated_at > ${cutoffIso}
            )
          UNION
          SELECT json_extract(fork.payload_json, '$.forkedFrom.threadId')
          FROM hot_roots
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = hot_roots.thread_id
          WHERE json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
        )
        SELECT
          thread.thread_id,
          thread.project_id,
          project.title AS project_title,
          project.workspace_root,
          thread.title,
          thread.provider_instance_id,
          thread.created_at,
          thread.updated_at,
          thread.archived_at,
          thread.payload_json,
          (SELECT COUNT(*) FROM orchestration_v2_projection_runs AS run WHERE run.thread_id = thread.thread_id) AS run_count
        FROM orchestration_v2_projection_threads AS thread
        LEFT JOIN projection_projects AS project ON project.project_id = thread.project_id
        WHERE thread.deleted_at IS NULL
          AND (
            thread.archived_at IS NOT NULL
            OR json_extract(thread.payload_json, '$.settledOverride') = 'settled'
          )
          AND thread.updated_at <= ${cutoffIso}
          AND thread.thread_id NOT IN (SELECT thread_id FROM hot_roots WHERE thread_id IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_effect_outbox AS effect
            WHERE effect.thread_id = thread.thread_id
              AND effect.status IN ('pending', 'running')
          )
        ORDER BY thread.updated_at ASC
        ${limitClause}
      `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new HistoryArchiveError({ operation: "find-eligible", path: archiveDbPath, cause }),
      ),
    );
  });

  const distillAndCompact: HistoryArchive["Service"]["distillAndCompact"] = Effect.fn(
    "HistoryArchive.distillAndCompact",
  )(function* (options) {
    const retentionDays = Math.max(0, options?.retentionDays ?? DEFAULT_HOT_RETENTION_DAYS);
    const betweenPages = options?.betweenPages ?? Effect.void;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const cutoffIso = DateTime.formatIso(
      DateTime.subtractDuration(now, Duration.days(retentionDays)),
    );

    const candidates = yield* findEligibleHotThreads(cutoffIso, options?.maxThreads);
    if (candidates.length === 0) {
      return {
        distilledThreadCount: 0,
        compactedThreadCount: 0,
        compactedItemCount: 0,
        savedBytes: 0,
      };
    }

    const db = yield* openArchiveDb("distill-and-compact");
    const existingStmt = db.prepare(
      "SELECT source_updated_at, hot_compacted_at FROM archived_threads WHERE thread_id = ?",
    );

    let distilledThreadCount = 0;
    let compactedThreadCount = 0;
    let compactedItemCount = 0;
    let savedBytes = 0;

    for (const candidate of candidates) {
      const existing = existingStmt.get(candidate.thread_id) as
        | { readonly source_updated_at: string; readonly hot_compacted_at: string | null }
        | undefined;
      const alreadyDistilled = existing?.source_updated_at === candidate.updated_at;
      const alreadyCompacted = alreadyDistilled && existing?.hot_compacted_at !== null;
      if (alreadyCompacted) continue;

      const messages = yield* sql<HotMessageRow>`
          SELECT message_id, role, created_at, payload_json, search_text
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${candidate.thread_id}
          ORDER BY created_at ASC, rowid ASC
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) =>
            new HistoryArchiveError({ operation: "read-messages", path: archiveDbPath, cause }),
        ),
      );

      const turnItems = yield* sql<HotTurnItemRow>`
          SELECT turn_item_id, ordinal, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${candidate.thread_id}
          ORDER BY ordinal ASC
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) =>
            new HistoryArchiveError({ operation: "read-turn-items", path: archiveDbPath, cause }),
        ),
      );

      const distilledMessages: Array<ArchivedMessage> = messages.map((row, ordinal) => ({
        messageId: row.message_id,
        ordinal,
        role: row.role,
        createdAt: row.created_at,
        text: extractMessageText(row),
      }));

      const firstUserPrompt = boundedPreview(
        distilledMessages.find((message) => message.role === "user")?.text ?? "",
        MAX_THREAD_PREVIEW_CHARS,
      );
      const finalAssistantMessage = boundedPreview(
        [...distilledMessages].reverse().find((message) => message.role === "assistant")?.text ??
          "",
        MAX_THREAD_PREVIEW_CHARS,
      );

      const toolSummaries: Array<DistilledToolSummaryRow> = [];
      const compactUpdates: Array<{
        readonly itemId: string;
        readonly payloadJson: string;
        readonly saved: number;
      }> = [];
      let errorCount = 0;

      for (const itemRow of turnItems) {
        const decoded = decodeTurnItemJson(itemRow.payload_json);
        if (Option.isNone(decoded)) continue;
        const item = decoded.value;
        if (item.type === "error" || item.status === "failed") errorCount += 1;

        if (!alreadyDistilled) {
          const summary = summarizeTurnItemForArchive(item, itemRow.ordinal);
          if (summary !== null) toolSummaries.push(summary);
        }

        const compacted = compactTurnItemForColdStorage(item);
        if (compacted !== item) {
          const nextJson = encodeTurnItemJson(compacted);
          const saved =
            Buffer.byteLength(itemRow.payload_json, "utf8") - Buffer.byteLength(nextJson, "utf8");
          if (saved > 0) {
            compactUpdates.push({
              itemId: itemRow.turn_item_id,
              payloadJson: nextJson,
              saved,
            });
          }
        }
      }

      const lifecycleState: ArchivedLifecycleState =
        candidate.archived_at !== null ? "archived" : "settled";
      const { branch, model, settledAt } = extractThreadPayloadFields(candidate.payload_json);

      // Commit the cold archive record BEFORE stripping raw bodies from the hot database.
      if (!alreadyDistilled) {
        yield* Effect.try({
          try: () => {
            db.exec("BEGIN IMMEDIATE");
            try {
              db.prepare("DELETE FROM archived_threads_fts WHERE thread_id = ?").run(
                candidate.thread_id,
              );
              db.prepare("DELETE FROM archived_messages_fts WHERE thread_id = ?").run(
                candidate.thread_id,
              );
              db.prepare("DELETE FROM archived_messages WHERE thread_id = ?").run(
                candidate.thread_id,
              );
              db.prepare("DELETE FROM archived_tool_summaries WHERE thread_id = ?").run(
                candidate.thread_id,
              );
              db.prepare(
                `INSERT INTO archived_threads (
                    thread_id, project_id, project_title, workspace_root, title, branch,
                    lifecycle_state, provider_instance_id, model, created_at, updated_at,
                    settled_at, archived_at, run_count, message_count, tool_call_count,
                    error_count, first_user_prompt, final_assistant_message,
                    source_updated_at, distilled_at, hot_compacted_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
                  ON CONFLICT(thread_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    project_title = excluded.project_title,
                    workspace_root = excluded.workspace_root,
                    title = excluded.title,
                    branch = excluded.branch,
                    lifecycle_state = excluded.lifecycle_state,
                    provider_instance_id = excluded.provider_instance_id,
                    model = excluded.model,
                    updated_at = excluded.updated_at,
                    settled_at = excluded.settled_at,
                    archived_at = excluded.archived_at,
                    run_count = excluded.run_count,
                    message_count = excluded.message_count,
                    tool_call_count = excluded.tool_call_count,
                    error_count = excluded.error_count,
                    first_user_prompt = excluded.first_user_prompt,
                    final_assistant_message = excluded.final_assistant_message,
                    source_updated_at = excluded.source_updated_at,
                    distilled_at = excluded.distilled_at,
                    hot_compacted_at = NULL`,
              ).run(
                candidate.thread_id,
                candidate.project_id,
                candidate.project_title,
                candidate.workspace_root,
                candidate.title,
                branch,
                lifecycleState,
                candidate.provider_instance_id,
                model,
                candidate.created_at,
                candidate.updated_at,
                settledAt,
                candidate.archived_at,
                candidate.run_count,
                distilledMessages.length,
                toolSummaries.length,
                errorCount,
                firstUserPrompt,
                finalAssistantMessage,
                candidate.updated_at,
                nowIso,
              );

              db.prepare(
                `INSERT INTO archived_threads_fts (
                    thread_id, title, project_title, branch, first_user_prompt, final_assistant_message
                  ) VALUES (?, ?, ?, ?, ?, ?)`,
              ).run(
                candidate.thread_id,
                candidate.title,
                candidate.project_title ?? "",
                branch ?? "",
                firstUserPrompt,
                finalAssistantMessage,
              );

              const insertMsg = db.prepare(
                `INSERT INTO archived_messages (
                    thread_id, message_id, ordinal, role, created_at, text
                  ) VALUES (?, ?, ?, ?, ?, ?)`,
              );
              const insertMsgFts = db.prepare(
                `INSERT INTO archived_messages_fts (
                    thread_id, message_id, role, text
                  ) VALUES (?, ?, ?, ?)`,
              );
              for (const message of distilledMessages) {
                insertMsg.run(
                  candidate.thread_id,
                  message.messageId,
                  message.ordinal,
                  message.role,
                  message.createdAt,
                  message.text,
                );
                if (message.text.trim().length > 0) {
                  insertMsgFts.run(
                    candidate.thread_id,
                    message.messageId,
                    message.role,
                    message.text,
                  );
                }
              }

              const insertTool = db.prepare(
                `INSERT INTO archived_tool_summaries (
                    thread_id, item_id, ordinal, run_id, type, tool_name, status, title, summary
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              );
              for (const summary of toolSummaries) {
                insertTool.run(
                  candidate.thread_id,
                  summary.itemId,
                  summary.ordinal,
                  summary.runId,
                  summary.type,
                  summary.toolName,
                  summary.status,
                  summary.title,
                  summary.summary,
                );
              }

              db.exec("COMMIT");
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }
          },
          catch: (cause) =>
            new HistoryArchiveError({ operation: "write-archive", path: archiveDbPath, cause }),
        });
        distilledThreadCount += 1;
      }

      // Compact bulky turn item payloads in bounded batches so the hot writer is never held long.
      let threadCompactedItems = 0;
      for (let offset = 0; offset < compactUpdates.length; offset += COMPACT_BATCH_SIZE) {
        const batch = compactUpdates.slice(offset, offset + COMPACT_BATCH_SIZE);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Re-check inside the transaction that the thread was not modified or reopened.
              const stillEligible = yield* sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count
                  FROM orchestration_v2_projection_threads
                  WHERE thread_id = ${candidate.thread_id}
                    AND deleted_at IS NULL
                    AND updated_at = ${candidate.updated_at}
                    AND (
                      archived_at IS NOT NULL
                      OR json_extract(payload_json, '$.settledOverride') = 'settled'
                    )
                `;
              if ((stillEligible[0]?.count ?? 0) === 0) return;
              for (const update of batch) {
                yield* sql`
                    UPDATE orchestration_v2_projection_turn_items
                    SET payload_json = ${update.payloadJson}
                    WHERE thread_id = ${candidate.thread_id}
                      AND turn_item_id = ${update.itemId}
                  `;
                threadCompactedItems += 1;
                savedBytes += update.saved;
              }
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new HistoryArchiveError({ operation: "compact-hot", path: archiveDbPath, cause }),
            ),
          );
        yield* Effect.yieldNow;
        yield* betweenPages;
      }

      yield* Effect.try({
        try: () => {
          db.prepare("UPDATE archived_threads SET hot_compacted_at = ? WHERE thread_id = ?").run(
            nowIso,
            candidate.thread_id,
          );
        },
        catch: (cause) =>
          new HistoryArchiveError({
            operation: "mark-compacted",
            path: archiveDbPath,
            cause,
          }),
      });

      if (threadCompactedItems > 0) {
        compactedThreadCount += 1;
        compactedItemCount += threadCompactedItems;
      }
      yield* betweenPages;
    }

    return {
      distilledThreadCount,
      compactedThreadCount,
      compactedItemCount,
      savedBytes,
    };
  });

  const search: HistoryArchive["Service"]["search"] = Effect.fn("HistoryArchive.search")(function* (
    input = {},
  ) {
    const exists = yield* fs.exists(archiveDbPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists && archiveDb === null) return [];

    const db = yield* openArchiveDb("search");
    const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, input.limit ?? DEFAULT_SEARCH_LIMIT));
    const ftsQuery = input.query ? buildFtsQuery(input.query) : null;

    return yield* Effect.try({
      try: () => {
        const filters: Array<string> = [];
        const params: Array<string | number> = [];
        if (input.projectId) {
          filters.push("t.project_id = ?");
          params.push(input.projectId);
        }
        if (input.branch) {
          filters.push("t.branch = ?");
          params.push(input.branch);
        }
        if (input.lifecycleState) {
          filters.push("t.lifecycle_state = ?");
          params.push(input.lifecycleState);
        }
        if (input.since) {
          filters.push("t.updated_at >= ?");
          params.push(input.since);
        }
        if (input.until) {
          filters.push("t.updated_at <= ?");
          params.push(input.until);
        }
        const whereClause = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

        if (ftsQuery === null) {
          const rows = db
            .prepare(
              `SELECT t.*, NULL AS snippet
                   FROM archived_threads AS t
                   ${whereClause}
                   ORDER BY t.updated_at DESC
                   LIMIT ?`,
            )
            .all(...params, limit) as unknown as ReadonlyArray<ArchiveThreadDbRow>;
          return rows.map(mapThreadSummaryRow);
        }

        const rows = db
          .prepare(
            `WITH matched AS (
                   SELECT thread_id,
                          bm25(archived_threads_fts) AS score,
                          snippet(archived_threads_fts, -1, '[', ']', '…', 20) AS snippet
                   FROM archived_threads_fts
                   WHERE archived_threads_fts MATCH ?
                   UNION ALL
                   SELECT thread_id,
                          bm25(archived_messages_fts) AS score,
                          snippet(archived_messages_fts, 3, '[', ']', '…', 20) AS snippet
                   FROM archived_messages_fts
                   WHERE archived_messages_fts MATCH ?
                 ),
                 ranked AS (
                   SELECT thread_id,
                          MIN(score) AS best_score,
                          MAX(snippet) AS snippet
                   FROM matched
                   GROUP BY thread_id
                 )
                 SELECT t.*, ranked.snippet AS snippet
                 FROM ranked
                 JOIN archived_threads AS t ON t.thread_id = ranked.thread_id
                 ${whereClause}
                 ORDER BY ranked.best_score ASC, t.updated_at DESC
                 LIMIT ?`,
          )
          .all(
            ftsQuery,
            ftsQuery,
            ...params,
            limit,
          ) as unknown as ReadonlyArray<ArchiveThreadDbRow>;
        return rows.map(mapThreadSummaryRow);
      },
      catch: (cause) =>
        new HistoryArchiveError({ operation: "search", path: archiveDbPath, cause }),
    });
  });

  const readThread: HistoryArchive["Service"]["readThread"] = Effect.fn(
    "HistoryArchive.readThread",
  )(function* (input) {
    const exists = yield* fs.exists(archiveDbPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists && archiveDb === null) return Option.none();

    const db = yield* openArchiveDb("read-thread");
    return yield* Effect.try({
      try: () => {
        const row = db
          .prepare("SELECT * FROM archived_threads WHERE thread_id = ?")
          .get(input.threadId) as ArchiveThreadDbRow | undefined;
        if (!row) return Option.none();

        const msgSql =
          input.messageLimit !== undefined && input.messageLimit > 0
            ? `SELECT message_id, ordinal, role, created_at, text
                 FROM archived_messages
                 WHERE thread_id = ?
                 ORDER BY ordinal ASC
                 LIMIT ?`
            : `SELECT message_id, ordinal, role, created_at, text
                 FROM archived_messages
                 WHERE thread_id = ?
                 ORDER BY ordinal ASC`;
        const rawMessages = (input.messageLimit !== undefined && input.messageLimit > 0
          ? db.prepare(msgSql).all(input.threadId, input.messageLimit)
          : db.prepare(msgSql).all(input.threadId)) as unknown as ReadonlyArray<{
          readonly message_id: string;
          readonly ordinal: number;
          readonly role: string;
          readonly created_at: string;
          readonly text: string;
        }>;
        const messages: Array<ArchivedMessage> = rawMessages.map((message) => ({
          messageId: message.message_id,
          ordinal: message.ordinal,
          role: message.role,
          createdAt: message.created_at,
          text: message.text,
        }));

        const toolSummaries: Array<ArchivedToolSummary> =
          input.includeTools === false
            ? []
            : (
                db
                  .prepare(
                    `SELECT item_id, ordinal, run_id, type, tool_name, status, title, summary
                       FROM archived_tool_summaries
                       WHERE thread_id = ?
                       ORDER BY ordinal ASC`,
                  )
                  .all(input.threadId) as unknown as ReadonlyArray<{
                  readonly item_id: string;
                  readonly ordinal: number;
                  readonly run_id: string | null;
                  readonly type: string;
                  readonly tool_name: string | null;
                  readonly status: string;
                  readonly title: string | null;
                  readonly summary: string;
                }>
              ).map((tool) => ({
                itemId: tool.item_id,
                ordinal: tool.ordinal,
                runId: tool.run_id,
                type: tool.type,
                toolName: tool.tool_name,
                status: tool.status,
                title: tool.title,
                summary: tool.summary,
              }));

        return Option.some({
          thread: mapThreadSummaryRow(row),
          messages,
          toolSummaries,
        });
      },
      catch: (cause) =>
        new HistoryArchiveError({ operation: "read-thread", path: archiveDbPath, cause }),
    });
  });

  const stats: HistoryArchive["Service"]["stats"] = Effect.fn("HistoryArchive.stats")(function* () {
    const fileStat = yield* fs.stat(archiveDbPath).pipe(Effect.orElseSucceed(() => null));
    if (fileStat === null && archiveDb === null) {
      return {
        archivePath: archiveDbPath,
        archiveBytes: 0,
        threadCount: 0,
        messageCount: 0,
        toolSummaryCount: 0,
        hotCompactedThreadCount: 0,
      };
    }
    const db = yield* openArchiveDb("stats");
    const counts = yield* Effect.try({
      try: () =>
        db
          .prepare(
            `SELECT
                   (SELECT COUNT(*) FROM archived_threads) AS thread_count,
                   (SELECT COUNT(*) FROM archived_messages) AS message_count,
                   (SELECT COUNT(*) FROM archived_tool_summaries) AS tool_summary_count,
                   (SELECT COUNT(*) FROM archived_threads WHERE hot_compacted_at IS NOT NULL) AS hot_compacted_thread_count`,
          )
          .get() as {
          readonly thread_count: number;
          readonly message_count: number;
          readonly tool_summary_count: number;
          readonly hot_compacted_thread_count: number;
        },
      catch: (cause) => new HistoryArchiveError({ operation: "stats", path: archiveDbPath, cause }),
    });
    const latestStat = yield* fs.stat(archiveDbPath).pipe(Effect.orElseSucceed(() => fileStat));
    return {
      archivePath: archiveDbPath,
      archiveBytes: latestStat === null ? 0 : Number(latestStat.size),
      threadCount: counts.thread_count,
      messageCount: counts.message_count,
      toolSummaryCount: counts.tool_summary_count,
      hotCompactedThreadCount: counts.hot_compacted_thread_count,
    };
  });

  return HistoryArchive.of({ distillAndCompact, search, readThread, stats });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return yield* makeHistoryArchive(config.historyArchiveDbPath);
});

export const layer = Layer.effect(HistoryArchive, make);
