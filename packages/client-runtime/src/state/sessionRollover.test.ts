import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { shouldNavigateToRolledOverThread, threadRolloverLinks } from "./sessionRollover.ts";

const env1 = EnvironmentId.make("env-1");
const env2 = EnvironmentId.make("env-2");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadC = ThreadId.make("thread-c");

describe("shouldNavigateToRolledOverThread", () => {
  it("returns the destination ref when still viewing the source thread", () => {
    expect(
      shouldNavigateToRolledOverThread({
        currentThreadRef: { environmentId: env1, threadId: threadA },
        sourceThreadRef: { environmentId: env1, threadId: threadA },
        rolledOverToThreadId: threadB,
      }),
    ).toEqual({ environmentId: env1, threadId: threadB });
  });

  it("returns null when the user already switched to another thread or environment", () => {
    expect(
      shouldNavigateToRolledOverThread({
        currentThreadRef: { environmentId: env1, threadId: threadC },
        sourceThreadRef: { environmentId: env1, threadId: threadA },
        rolledOverToThreadId: threadB,
      }),
    ).toBeNull();
    expect(
      shouldNavigateToRolledOverThread({
        currentThreadRef: { environmentId: env2, threadId: threadA },
        sourceThreadRef: { environmentId: env1, threadId: threadA },
        rolledOverToThreadId: threadB,
      }),
    ).toBeNull();
    expect(
      shouldNavigateToRolledOverThread({
        currentThreadRef: null,
        sourceThreadRef: { environmentId: env1, threadId: threadA },
        rolledOverToThreadId: threadB,
      }),
    ).toBeNull();
  });

  it("returns null when there is no rollover or destination matches source", () => {
    expect(
      shouldNavigateToRolledOverThread({
        currentThreadRef: { environmentId: env1, threadId: threadA },
        sourceThreadRef: { environmentId: env1, threadId: threadA },
        rolledOverToThreadId: undefined,
      }),
    ).toBeNull();
    expect(
      shouldNavigateToRolledOverThread({
        currentThreadRef: { environmentId: env1, threadId: threadA },
        sourceThreadRef: { environmentId: env1, threadId: threadA },
        rolledOverToThreadId: threadA,
      }),
    ).toBeNull();
  });
});

describe("threadRolloverLinks", () => {
  it("returns empty links for nullish or plain threads", () => {
    expect(threadRolloverLinks(null)).toEqual({});
    expect(threadRolloverLinks(undefined)).toEqual({});
    expect(threadRolloverLinks({})).toEqual({});
  });

  it("extracts rolledOverFrom and rolledOverTo links", () => {
    expect(
      threadRolloverLinks({
        rolledOverFrom: { threadId: threadA, part: 1 },
        rolledOverTo: { threadId: threadC },
      }),
    ).toEqual({
      rolledOverFrom: { threadId: threadA, part: 1 },
      rolledOverTo: { threadId: threadC },
    });
  });
});
