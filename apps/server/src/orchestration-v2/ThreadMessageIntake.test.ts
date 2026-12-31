// oxlint-disable effecttsgo/node-builtin-import -- seeds and reads attachment files synchronously to assert what intake stored
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SessionRolloverService from "./SessionRolloverService.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorCommandRejectedError, OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

function makeIntakeRuntime(captured: Array<OrchestrationV2ServerCommand>) {
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.merge(baseRuntime, decoratedThreads);
}

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-answer");
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:answer:thread", makeThread(threadId, now), now)],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-1"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: { q: ["Selected option"] },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ambiguous");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:ambiguous:thread", makeThread(threadId, now), now)],
      });
      return yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-ambiguous"),
        threadId,
        requestId: RuntimeRequestId.make("request-ambiguous"),
        answers: { q: ["one"] },
        attachmentsByQuestionId: {
          q: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-guest");
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const guestThread = makeThread(threadId, now, {
      guestShare: {
        id: GuestShareId.make("share:guest-files"),
        host: "guest.example.test",
        createdAt: nowIso,
        expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        guestName: "Guest",
        messages: [
          {
            id: guestMessageId,
            text: "",
            status: "pending",
            submittedAt: nowIso,
            attachments: [guestFile],
          },
        ],
      },
    });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:guest:thread", guestThread, now)],
      });
      const send = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId: MessageId.make("message-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);

      yield* send;
      expect(captured).toMatchObject([{ type: "message.dispatch", attachments: [guestFile] }]);

      yield* sink.write({
        events: [
          {
            id: EventId.make("intake:guest:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...guestThread, deletedAt: now },
          },
        ],
      });
      expect((yield* send)._tag).toBe("AttachmentClaimError");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const attachedRunId = RunId.make("attached");
      const bareRunId = RunId.make("bare");
      const attachedMessageId = MessageId.make("attached");
      const bareMessageId = MessageId.make("bare");
      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          threadCreatedEvent("intake:logout:thread", thread, now),
          messageUpdatedEvent(
            "intake:logout:msg:attached",
            makeMessage(threadId, attachedMessageId, now, {
              runId: attachedRunId,
              role: "user",
              text: "first",
              attachments: [image],
            }),
            now,
          ),
          messageUpdatedEvent(
            "intake:logout:msg:bare",
            makeMessage(threadId, bareMessageId, now, {
              runId: bareRunId,
              role: "user",
              text: "second",
              attachments: [],
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:attached",
            "run.created",
            makeRun(threadId, attachedRunId, now, {
              ordinal: 1,
              userMessageId: attachedMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:bare",
            "run.created",
            makeRun(threadId, bareRunId, now, {
              ordinal: 2,
              userMessageId: bareMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
        ],
      });
      // Record an accepted command receipt for a run that already left the queue.
      yield* sink.commitCommand({
        commandId: CommandId.make("edit-replayed-false"),
        commandType: "queued-run.edit",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:logout:replayed-receipt"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      // The edit omits `attachments`, as an older client's does, so the queued ones stay.
      const edit = (run: string, managesProviders: boolean) =>
        dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
          },
          { managesProviders },
        ).pipe(Effect.flip);

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      expect(captured).toEqual([]);
      yield* edit("attached", false);
      yield* edit("bare", true);
      // A retry of an accepted edit reaches its receipt after its run left the queue.
      yield* edit("replayed", false);
      // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
      expect(captured[2]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "a retried attachment send reports the original rejection, not a request id conflict",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-rejected-send"), now);
      const commandId = CommandId.make("send-rejected");
      const result = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:rejected-send:thread", thread, now)],
        });
        // The first attempt was refused by dispatch: a rejected receipt, no message and no run.
        yield* sink.commitRejectedCommand({
          commandId,
          threadId: thread.id,
          commandType: "message.dispatch",
          rejectedAt: now,
          error: "The original reason.",
        });
        const send = yield* ThreadMessageIntake.makeAttachmentSender;
        return yield* send({
          retryable: true,
          projectId: thread.projectId,
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("message-rejected-send"),
          text: "",
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-rejected-send" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );

      expect(result._tag).not.toBe("AttachmentSendConflictError");
      expect(result.message).toContain("The original reason.");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a cancelled replay keeps the accepted attachment and drops only its own copy", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-replay");
    const messageId = MessageId.make("replayed");
    const commandId = CommandId.make("dispatch-replay");
    const id = ChatAttachmentId.make(createPendingAttachmentId());
    const upload = {
      type: "image" as const,
      id,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const stored = { ...upload, id: ChatAttachmentId.make(createAttachmentId(threadId)!) };
    const storedPath = NodePath.join(config.attachmentsDir, `${stored.id}.png`);
    NodeFS.writeFileSync(storedPath, new Uint8Array([1, 2, 3]));
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("replay:thread", makeThread(threadId, now), now)],
      });
      const command: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text: "photo",
        attachments: [upload],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      };
      // Pause after the retry claimed its own copy, then commit the original.
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const claimed = yield* Deferred.make<void>();
      const retry = yield* dispatchCommand(command).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: () => Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Effect.never)),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(claimed);
      yield* sink.commitCommand({
        commandId,
        commandType: "message.dispatch",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          messageUpdatedEvent(
            "replay:message",
            makeMessage(threadId, messageId, now, {
              role: "user",
              text: "photo",
              attachments: [stored],
            }),
            now,
          ),
        ],
      });
      yield* Fiber.interrupt(retry);
    }).pipe(Effect.provide(makeIntakeRuntime([])));
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.startsWith("thread-replay-")),
    ).toEqual([NodePath.basename(storedPath)]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each(["edit", "send", "refused send", "stored edit"] as const)(
  "an interrupted %s leaves only attachment copies a message uses",
  (kind) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-cut-off");
      const commandId = CommandId.make("cut-off");
      const id = ChatAttachmentId.make(createPendingAttachmentId());
      const upload = {
        type: "image" as const,
        id,
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${id}.png`),
        new Uint8Array([1, 2, 3]),
      );
      const copies = () =>
        NodeFS.readdirSync(config.attachmentsDir).filter((file) =>
          file.startsWith("thread-cut-off-"),
        );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("cut-off:thread", makeThread(threadId, now), now)],
        });
        if (kind === "stored edit") {
          const run = makeRun(threadId, RunId.make("run-cut-off"), now, { status: "queued" });
          yield* sink.write({
            events: [
              runEvent("cut-off:run", "run.created", run),
              messageUpdatedEvent(
                "cut-off:message",
                makeMessage(threadId, run.userMessageId, now, { role: "user", runId: run.id }),
                now,
              ),
            ],
          });
        }
        if (kind === "refused send") {
          yield* sink.commitRejectedCommand({
            commandId,
            threadId,
            commandType: "message.dispatch",
            rejectedAt: now,
            error: "The original reason.",
          });
        }
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const claimed = yield* Deferred.make<void>();
        const request = yield* dispatchCommand(
          kind === "edit" || kind === "stored edit"
            ? {
                type: "queued-run.edit",
                commandId,
                threadId,
                runId: RunId.make("run-cut-off"),
                text: "photo",
                attachments: [upload],
              }
            : {
                type: "message.dispatch",
                commandId,
                threadId,
                messageId: MessageId.make("message-cut-off"),
                text: "photo",
                attachments: [upload],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "user",
                creationSource: "web",
              },
        ).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, {
            ...threads,
            // Waits like a dispatch behind the thread lock, or loses the result of a stored edit.
            dispatch: (command) =>
              (kind === "stored edit" ? threads.dispatch(command) : Effect.void).pipe(
                Effect.andThen(Deferred.succeed(claimed, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(claimed);
        expect(copies()).toHaveLength(1);
        yield* Fiber.interrupt(request);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-cut-off" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );
      expect(copies()).toHaveLength(kind === "stored edit" ? 1 : 0);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("replays an accepted queued-run.edit receipt even after its pending upload expires", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread-edit-replay"), now);
    const commandId = CommandId.make("edit-replay-pending");
    const pendingUpload = {
      type: "image" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId()!),
      name: "expired.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const { replayed, missing } = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:edit-replay:thread", thread, now)],
      });
      yield* sink.commitCommand({
        commandId,
        commandType: "queued-run.edit",
        threadId: thread.id,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:edit-replay:event"),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const edit = (id: CommandId) =>
        dispatchCommand({
          type: "queued-run.edit",
          commandId: id,
          threadId: thread.id,
          runId: RunId.make("queued-edit-replay"),
          text: "edited",
          attachments: [pendingUpload],
        });
      return {
        replayed: yield* edit(commandId),
        missing: yield* edit(CommandId.make("edit-missing-pending")).pipe(Effect.flip),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-edit-replay" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(replayed.replayed).toBe(true);
    expect(replayed.storedEvents.map((entry) => entry.event.id)).toEqual([
      EventId.make("intake:edit-replay:event"),
    ]);
    expect(missing._tag).toBe("AttachmentClaimError");
  }).pipe(Effect.provide(layerIntakeTest)),
);

const fakeCodexAdapter = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for rollover intake tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerRolloverTest = (
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {
    sessionRolloverEnabled: true,
    sessionRolloverRunThreshold: 2,
    sessionRolloverCompactionThreshold: 2,
  },
) =>
  ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-rollover-intake-",
  }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(ServerSettings.layerTest(settingsOverrides)),
  );

function seedEligibleSourceThread(input: {
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly pinnedAt?: DateTime.Utc | null;
  readonly pinOrderKey?: string | null;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
}) {
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const thread = makeThread(input.threadId, input.now, {
      title: "Long session (2024)",
      branch: input.branch ?? "feat/rollover",
      worktreePath: input.worktreePath ?? null,
      ...(input.pinnedAt !== undefined ? { pinnedAt: input.pinnedAt } : {}),
      ...(input.pinOrderKey !== undefined ? { pinOrderKey: input.pinOrderKey } : {}),
    });
    const run1 = makeRun(input.threadId, RunId.make(`${input.threadId}:run-1`), input.now, {
      ordinal: 1,
      status: "completed",
    });
    const run2 = makeRun(input.threadId, RunId.make(`${input.threadId}:run-2`), input.now, {
      ordinal: 2,
      status: "completed",
    });
    const msg1 = makeMessage(input.threadId, MessageId.make(`${input.threadId}:msg-1`), input.now, {
      runId: run1.id,
      role: "user",
      text: "Original user goal",
    });
    yield* sink.write({
      events: [
        threadCreatedEvent(`${input.threadId}:created`, thread, input.now),
        runEvent(`${input.threadId}:run-1`, "run.created", run1, input.now),
        runEvent(`${input.threadId}:run-2`, "run.created", run2, input.now),
        messageUpdatedEvent(`${input.threadId}:msg-1`, msg1, input.now),
      ],
    });
    return { thread, run1, run2 };
  });
}

it.effect(
  "rolls over an eligible thread on user send, moves pin, settles source, and attaches handoff brief",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sourceThreadId = ThreadId.make("thread-rollover-happy");
      const worktreeDir = NodeFS.mkdtempSync(
        NodePath.join((yield* ServerConfig.ServerConfig).baseDir, "rollover-wt-"),
      );
      const pinnedAt = DateTime.subtract(now, { minutes: 5 });

      const result = yield* Effect.gen(function* () {
        yield* seedEligibleSourceThread({
          threadId: sourceThreadId,
          now,
          pinnedAt,
          pinOrderKey: "a0",
          worktreePath: worktreeDir,
          branch: "feat/rollover-happy",
        });

        const dispatchResult = yield* dispatchCommand({
          type: "message.dispatch",
          commandId: CommandId.make("rollover-happy-cmd"),
          threadId: sourceThreadId,
          messageId: MessageId.make("rollover-happy-msg"),
          text: "Next task on the new thread",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
          allowRollover: true,
        });

        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sourceAfter = yield* threads.getThreadRecords(sourceThreadId, ["runs"]);
        const targetAfter = yield* threads.getThreadRecords(dispatchResult.rolledOverToThreadId!, [
          "runs",
          "messages",
          "contextHandoffs",
        ]);
        return { dispatchResult, sourceAfter, targetAfter };
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-rollover-happy" },
            ProviderAdapterRegistry.layerFromAdapters([fakeCodexAdapter]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );

      const newThreadId = result.dispatchResult.rolledOverToThreadId;
      expect(newThreadId).toBeDefined();
      expect(newThreadId).not.toBe(sourceThreadId);

      // Source is linked, unpinned, and settled.
      expect(result.sourceAfter.thread.rolledOverTo).toEqual({ threadId: newThreadId });
      expect(result.sourceAfter.thread.pinnedAt).toBeNull();
      expect(result.sourceAfter.thread.pinOrderKey).toBeNull();
      expect(result.sourceAfter.thread.settledAt).not.toBeNull();

      // New thread inherits workspace/branch/pin, increments title, and gets brief + first run.
      expect(result.targetAfter.thread.title).toBe("Long session (2024) (2)");
      expect(result.targetAfter.thread.titleRenamed).toBe(true);
      expect(result.targetAfter.thread.worktreePath).toBe(worktreeDir);
      expect(result.targetAfter.thread.branch).toBe("feat/rollover-happy");
      expect(result.targetAfter.thread.rolledOverFrom).toEqual({
        threadId: sourceThreadId,
        part: 2,
      });
      expect(result.targetAfter.thread.pinnedAt).toEqual(pinnedAt);
      expect(result.targetAfter.thread.pinOrderKey).toBe("a0");
      expect(result.targetAfter.runs).toHaveLength(1);
      expect(result.targetAfter.messages.map((m) => m.text)).toEqual([
        "Next task on the new thread",
      ]);
      expect(result.targetAfter.contextHandoffs).toHaveLength(1);
      const handoff = result.targetAfter.contextHandoffs[0]!;
      expect(handoff.strategy).toBe("manual_context");
      expect(handoff.status).toBe("ready");
      expect(handoff.targetRunId).toBe(result.targetAfter.runs[0]!.id);
      expect(handoff.history).toBeUndefined();
      expect(handoff.summaryText).toContain(`Session rolled over from thread ${sourceThreadId}`);
      expect(handoff.summaryText).toContain("Original user goal");
    }).pipe(Effect.provide(layerRolloverTest())),
);

it.effect(
  "falls back cleanly to old thread with attachment preserved when rollover thread.create is rejected",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const now = yield* DateTime.now;
      const sourceThreadId = ThreadId.make("thread-rollover-fallback");
      const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${pendingId}.png`),
        new Uint8Array([9, 8, 7]),
      );

      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "thread-message-intake-rollover-fallback" },
        ProviderAdapterRegistry.layerFromAdapters([fakeCodexAdapter]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const rejectedCreateLayer = Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          return ThreadManagementService.ThreadManagementService.of({
            ...threads,
            dispatch: (command) =>
              command.type === "thread.create" && command.rollover !== undefined
                ? Effect.fail(
                    new OrchestratorCommandRejectedError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "Simulated race rejection",
                    }),
                  )
                : threads.dispatch(command),
          });
        }),
      ).pipe(Layer.provide(baseRuntime));

      const { dispatchResult, sourceAfter } = yield* Effect.gen(function* () {
        yield* seedEligibleSourceThread({ threadId: sourceThreadId, now });
        const dispatchResult = yield* dispatchCommand({
          type: "message.dispatch",
          commandId: CommandId.make("rollover-fallback-cmd"),
          threadId: sourceThreadId,
          messageId: MessageId.make("rollover-fallback-msg"),
          text: "Fallback message with image",
          attachments: [
            {
              type: "image",
              id: pendingId,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
          allowRollover: true,
        });
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sourceAfter = yield* threads.getThreadRecords(sourceThreadId, ["messages", "runs"]);
        return { dispatchResult, sourceAfter };
      }).pipe(Effect.provide(Layer.merge(baseRuntime, rejectedCreateLayer)));

      expect(dispatchResult.rolledOverToThreadId).toBeUndefined();
      expect(sourceAfter.thread.rolledOverTo).toBeUndefined();
      const sentMessage = sourceAfter.messages.find(
        (message) => message.id === MessageId.make("rollover-fallback-msg"),
      );
      expect(sentMessage).toBeDefined();
      expect(sentMessage!.attachments).toHaveLength(1);
      const savedPath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment: sentMessage!.attachments[0]!,
      });
      expect(savedPath).not.toBeNull();
      expect(NodeFS.readFileSync(savedPath!)).toEqual(Buffer.from([9, 8, 7]));
    }).pipe(Effect.provide(layerRolloverTest())),
);

it.effect("replays an accepted rollover idempotently without double-sending", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sourceThreadId = ThreadId.make("thread-rollover-replay");

    const { first, second, targetRuns } = yield* Effect.gen(function* () {
      yield* seedEligibleSourceThread({ threadId: sourceThreadId, now });
      const cmd: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> = {
        type: "message.dispatch",
        commandId: CommandId.make("rollover-replay-cmd"),
        threadId: sourceThreadId,
        messageId: MessageId.make("rollover-replay-msg"),
        text: "Idempotent send",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        allowRollover: true,
      };
      const first = yield* dispatchCommand(cmd);
      const second = yield* dispatchCommand(cmd);
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const targetAfter = yield* threads.getThreadRecords(first.rolledOverToThreadId!, ["runs"]);
      return { first, second, targetRuns: targetAfter.runs };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-rollover-replay" },
          ProviderAdapterRegistry.layerFromAdapters([fakeCodexAdapter]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(first.rolledOverToThreadId).toBeDefined();
    expect(second.rolledOverToThreadId).toBe(first.rolledOverToThreadId);
    expect(second.replayed).toBe(true);
    expect(targetRuns).toHaveLength(1);
  }).pipe(Effect.provide(layerRolloverTest())),
);

it.effect("serializes concurrent sends so only one rollover thread is created", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sourceThreadId = ThreadId.make("thread-rollover-concurrent");

    const { results, sourceAfter } = yield* Effect.gen(function* () {
      yield* seedEligibleSourceThread({ threadId: sourceThreadId, now });
      const sendOne = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("rollover-concurrent-1"),
        threadId: sourceThreadId,
        messageId: MessageId.make("rollover-concurrent-msg-1"),
        text: "First concurrent message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        allowRollover: true,
      });
      const sendTwo = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("rollover-concurrent-2"),
        threadId: sourceThreadId,
        messageId: MessageId.make("rollover-concurrent-msg-2"),
        text: "Second concurrent message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        allowRollover: true,
      });
      const results = yield* Effect.all([sendOne, sendTwo], { concurrency: "unbounded" });
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sourceAfter = yield* threads.getThreadRecords(sourceThreadId, ["runs"]);
      return { results, sourceAfter };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-rollover-concurrent" },
          ProviderAdapterRegistry.layerFromAdapters([fakeCodexAdapter]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    const rolledOverIds = results
      .map((result) => result.rolledOverToThreadId)
      .filter((id): id is ThreadId => id !== undefined);
    expect(rolledOverIds).toHaveLength(2);
    expect(new Set(rolledOverIds).size).toBe(1);
    expect(sourceAfter.thread.rolledOverTo).toEqual({ threadId: rolledOverIds[0] });
    expect(sourceAfter.thread.settledOverride).toBe("settled");
  }).pipe(Effect.provide(layerRolloverTest())),
);

it.effect("does not poison retries when a previous rollover create left a rejected receipt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const sourceThreadId = ThreadId.make("thread-rollover-rejected-receipt");
    const cmdId = CommandId.make("rollover-rejected-retry-cmd");
    const { rolloverCommandId, newThreadId } = SessionRolloverService.deriveRolloverIds(
      sourceThreadId,
      cmdId,
    );

    const { retryResult, sourceAfter, targetExists } = yield* Effect.gen(function* () {
      yield* seedEligibleSourceThread({ threadId: sourceThreadId, now });
      const threads = yield* ThreadManagementService.ThreadManagementService;
      // Record a real rejected receipt on rolloverCommandId by passing a mismatched expectedLatestRunId.
      const rejected = yield* threads
        .dispatch({
          type: "thread.create",
          commandId: rolloverCommandId,
          threadId: newThreadId,
          projectId: ProjectId.make("project-1"),
          title: "Long thread (2)",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/rollover",
          worktreePath: "/tmp/rollover-wt",
          createdBy: "user",
          creationSource: "web",
          rollover: {
            sourceThreadId,
            expectedLatestRunId: RunId.make("run-mismatch"),
            part: PositiveInt.make(2),
            brief: TrimmedNonEmptyString.make("brief"),
          },
        })
        .pipe(Effect.result);
      expect(rejected._tag).toBe("Failure");

      // Retrying the original message commandId must fall back to the source thread without settling it.
      const retryResult = yield* dispatchCommand({
        type: "message.dispatch",
        commandId: cmdId,
        threadId: sourceThreadId,
        messageId: MessageId.make("rollover-rejected-retry-msg"),
        text: "Retry after rejected rollover",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        allowRollover: true,
      });
      const sourceAfter = yield* threads.getThreadRecords(sourceThreadId, ["messages"]);
      const targetExists = (yield* threads.getThreadShell(newThreadId)) !== null;
      return { retryResult, sourceAfter, targetExists };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-rollover-rejected-receipt" },
          ProviderAdapterRegistry.layerFromAdapters([fakeCodexAdapter]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(retryResult.rolledOverToThreadId).toBeUndefined();
    expect(targetExists).toBe(false);
    expect(sourceAfter.thread.settledAt).toBeNull();
    expect(
      sourceAfter.messages.some(
        (message) => message.id === MessageId.make("rollover-rejected-retry-msg"),
      ),
    ).toBe(true);
  }).pipe(Effect.provide(layerRolloverTest())),
);
