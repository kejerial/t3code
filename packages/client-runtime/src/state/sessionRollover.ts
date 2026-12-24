import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { scopeThreadRef } from "../environment/index.ts";

export interface ThreadRolloverFromLink {
  readonly threadId: ThreadId;
  readonly part: number;
}

export interface ThreadRolloverToLink {
  readonly threadId: ThreadId;
}

export interface ThreadRolloverLinks {
  readonly rolledOverFrom?: ThreadRolloverFromLink;
  readonly rolledOverTo?: ThreadRolloverToLink;
}

/**
 * Returns the rolled-over destination thread only when the user is still viewing
 * the source thread, so a rollover never hijacks focus after switching away.
 */
export function shouldNavigateToRolledOverThread(input: {
  readonly currentThreadRef: ScopedThreadRef | null;
  readonly sourceThreadRef: ScopedThreadRef;
  readonly rolledOverToThreadId: ThreadId | undefined;
}): ScopedThreadRef | null {
  const { currentThreadRef, sourceThreadRef, rolledOverToThreadId } = input;
  if (
    rolledOverToThreadId === undefined ||
    rolledOverToThreadId === sourceThreadRef.threadId ||
    currentThreadRef === null ||
    currentThreadRef.environmentId !== sourceThreadRef.environmentId ||
    currentThreadRef.threadId !== sourceThreadRef.threadId
  ) {
    return null;
  }
  return scopeThreadRef(sourceThreadRef.environmentId, rolledOverToThreadId);
}

/** Extracts bidirectional session-rollover links from a thread shell or projection. */
export function threadRolloverLinks(
  thread:
    | {
        readonly rolledOverFrom?: ThreadRolloverFromLink | undefined;
        readonly rolledOverTo?: ThreadRolloverToLink | undefined;
      }
    | null
    | undefined,
): ThreadRolloverLinks {
  if (thread == null) return {};
  return {
    ...(thread.rolledOverFrom === undefined ? {} : { rolledOverFrom: thread.rolledOverFrom }),
    ...(thread.rolledOverTo === undefined ? {} : { rolledOverTo: thread.rolledOverTo }),
  };
}
