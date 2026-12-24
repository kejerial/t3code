import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HostPressure,
  type HostPressureAgent,
  HostPressureKind,
  type HostResourcesSnapshot,
  hostPressureWarningKinds,
} from "@t3tools/contracts/resourceTelemetry";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

export function hostPressureSummary(strained: ReadonlyArray<ShownHostPressure>) {
  const count = strained.length;
  const kind = strained[0]!.kinds[0]!;
  if (strained.some((entry) => entry.kinds[0] !== kind))
    return msg`${{ count }} machines need attention`;
  switch (kind) {
    case "memory":
      return msg`${{ count }} machines are low on memory`;
    case "disk":
      return msg`${{ count }} machines are almost out of disk space`;
    case "io":
      return msg`${{ count }} machines have disk I/O waits`;
    case "cpu":
      return msg`${{ count }} machines are overloaded`;
  }
}

export function hostPressureTitle(kind: HostPressureKind, name: string | null) {
  switch (kind) {
    case "memory":
      return name === null ? msg("Low on memory") : msg`${{ name }} is low on memory`;
    case "disk":
      return name === null
        ? msg("Almost out of disk space")
        : msg`${{ name }} is almost out of disk space`;
    case "io":
      return name === null ? msg("Disk I/O waits") : msg`Disk I/O waits on ${{ name }}`;
    case "cpu":
      return name === null ? msg("Machine overloaded") : msg`${{ name }} is overloaded`;
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
export function hostPressureExplanation(
  kind: HostPressureKind,
  pressure: HostPressure | null,
  formatBytes: (bytes: number) => string,
) {
  switch (kind) {
    case "memory":
      if (pressure?.macOSMemory) return macOSMemoryMessage(pressure.macOSMemory, formatBytes);
      return msg(
        "Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.",
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? msg("Agents fail once the disk is full. Remove worktrees you no longer need.")
        : msg`${{ free: formatBytes(pressure.diskFreeBytes) }} left where T3 Code keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.`;
    case "cpu":
      return msg("Some tasks are waiting for a free CPU.");
    case "io":
      return msg("Some tasks are waiting for disk reads or writes.");
  }
}

export function macOSMemoryMessage(
  memory: NonNullable<HostPressure["macOSMemory"]>,
  formatBytes: (bytes: number) => string,
) {
  return memory.agentBytes === null
    ? msg("macOS can include local agents and their tools in T3 Code’s memory total.")
    : msg`Local agents and their tools use about ${{ usage: formatBytes(memory.agentBytes) }}. macOS can include this in T3 Code’s memory total.`;
}

/** One machine's warning of one kind, hidden on this device. */
export const HostPressureDismissal = Schema.Struct({
  environmentId: Schema.String,
  kind: HostPressureKind,
  /** The episode's start time; null from a server that does not send it. */
  since: Schema.NullOr(Schema.Number),
  /** When it may show again, in epoch ms; null hides it until the episode ends. */
  until: Schema.NullOr(Schema.Number),
});
export type HostPressureDismissal = typeof HostPressureDismissal.Type;

export const HostPressureDismissals = Schema.Array(HostPressureDismissal);
export type HostPressureDismissals = typeof HostPressureDismissals.Type;

export type HostPressureHide = "untilClear" | "hour" | "tomorrow";

export interface HostPressureTarget {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
}

const HOUR_MS = 60 * 60 * 1000;

const episodeOf = (pressure: HostPressure, kind: HostPressureKind) =>
  kind === "memory" && pressure.macOSMemory
    ? pressure.macOSMemory.since
    : (pressure.severeSince?.[kind] ?? null);

/**
 * Warning kinds not hidden. A timed hide lasts until its time; "until it clears" covers one
 * episode, so the problem returning, or a gap nobody watched, shows it again.
 */
export function shownHostPressureKinds(
  dismissals: HostPressureDismissals,
  target: HostPressureTarget,
  now: number,
): ReadonlyArray<HostPressureKind> {
  return hostPressureWarningKinds(target.pressure).filter(
    (kind) =>
      !dismissals.some(
        (dismissal) =>
          dismissal.environmentId === target.environmentId &&
          dismissal.kind === kind &&
          (dismissal.until === null
            ? dismissal.since === episodeOf(target.pressure, kind)
            : now < dismissal.until),
      ),
  );
}

/** Without episode times the end of a problem is unknowable, so only timed hides are offered. */
export function canHideHostPressureUntilClear(targets: ReadonlyArray<HostPressureTarget>): boolean {
  return targets.every((target) => target.pressure.severeSince !== undefined);
}

/** 9:00 the next local day, the default "Tomorrow" snooze. */
function tomorrowMorning(now: number): number {
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  const date = new Date(now);
  // Hour first: advancing a late time can land in a DST gap and roll into the day after.
  date.setHours(9, 0, 0, 0);
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

/** A target with the kinds its notice displayed. */
export interface ShownHostPressure extends HostPressureTarget {
  readonly kinds: ReadonlyArray<HostPressureKind>;
}

/**
 * Hides the kinds the notice displayed, dropping hides that have expired. Not recomputed here:
 * a hide expiring between render and press would hide a kind the user never saw.
 */
export function hideHostPressure(
  dismissals: HostPressureDismissals,
  targets: ReadonlyArray<ShownHostPressure>,
  hide: HostPressureHide,
  now: number,
): HostPressureDismissals {
  const added = targets.flatMap((target) =>
    target.kinds.map((kind): HostPressureDismissal => {
      const since = episodeOf(target.pressure, kind);
      return {
        environmentId: target.environmentId,
        kind,
        since,
        until:
          hide === "tomorrow"
            ? tomorrowMorning(now)
            : hide === "hour" || since === null
              ? now + HOUR_MS
              : null,
      };
    }),
  );
  const replaced = (dismissal: HostPressureDismissal) =>
    added.some(
      (next) => next.environmentId === dismissal.environmentId && next.kind === dismissal.kind,
    );
  return [
    ...dismissals.filter(
      (dismissal) => !replaced(dismissal) && (dismissal.until === null || now < dismissal.until),
    ),
    ...added,
  ];
}

export interface EnvironmentMemoryInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly resources: HostResourcesSnapshot | null;
  readonly pressure: HostPressure | undefined;
  readonly loading: boolean;
}

export interface EnvironmentMemorySummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly loading: boolean;
  readonly sessionBytes: number | null;
  readonly sessionCount: number | null;
  readonly topAgents: ReadonlyArray<HostPressureAgent>;
  readonly hostUsedBytes: number | null;
  readonly hostTotalBytes: number | null;
}

export interface CombinedMemorySummary {
  readonly environments: ReadonlyArray<EnvironmentMemorySummary>;
  readonly totalSessionBytes: number | null;
  readonly totalSessionCount: number;
  readonly anyLoading: boolean;
}

export function summarizeEnvironmentMemory(
  inputs: ReadonlyArray<EnvironmentMemoryInput>,
): CombinedMemorySummary {
  const summaries = inputs.map((input): EnvironmentMemorySummary => {
    const agentMemory = input.resources?.agentMemory;
    let sessionBytes: number | null = null;
    let sessionCount: number | null = null;
    let topAgents: ReadonlyArray<HostPressureAgent> = [];

    if (agentMemory !== undefined && agentMemory !== null) {
      sessionBytes = agentMemory.totalBytes;
      sessionCount = agentMemory.agentCount;
      topAgents = agentMemory.topAgents;
    } else if (
      input.pressure?.macOSMemory !== undefined &&
      input.pressure.macOSMemory !== null &&
      input.pressure.macOSMemory.agentBytes !== null
    ) {
      sessionBytes = input.pressure.macOSMemory.agentBytes;
      sessionCount = input.pressure.heaviestAgents.length;
      topAgents = input.pressure.heaviestAgents;
    } else if (
      input.pressure !== undefined &&
      input.pressure.memory !== "none" &&
      input.pressure.heaviestAgents.length > 0
    ) {
      sessionBytes = input.pressure.heaviestAgents.reduce(
        (sum, agent) => sum + agent.memoryBytes,
        0,
      );
      sessionCount = input.pressure.heaviestAgents.length;
      topAgents = input.pressure.heaviestAgents;
    }

    const hostTotalBytes = input.resources ? input.resources.totalMemoryBytes : null;
    const hostUsedBytes = input.resources
      ? Math.max(0, input.resources.totalMemoryBytes - input.resources.availableMemoryBytes)
      : null;

    return {
      environmentId: input.environmentId,
      label: input.label,
      loading: input.loading,
      sessionBytes,
      sessionCount,
      topAgents,
      hostUsedBytes,
      hostTotalBytes,
    };
  });

  const ordered =
    summaries.length <= 1
      ? summaries
      : [...summaries].sort(
          (left, right) => (right.sessionBytes ?? -1) - (left.sessionBytes ?? -1),
        );

  let totalSessionBytes: number | null = null;
  let totalSessionCount = 0;
  for (const entry of ordered) {
    if (entry.sessionBytes !== null) {
      totalSessionBytes = (totalSessionBytes ?? 0) + entry.sessionBytes;
    }
    if (entry.sessionCount !== null) {
      totalSessionCount += entry.sessionCount;
    }
  }

  return {
    environments: ordered,
    totalSessionBytes,
    totalSessionCount,
    anyLoading: inputs.some((entry) => entry.loading),
  };
}

export function memoryUsageTitle(machineName: string | null) {
  return machineName === null ? msg("Memory usage") : msg`${{ name: machineName }} memory`;
}

export function memoryUsageSummaryText(
  sessionBytes: number | null,
  hostUsedBytes: number | null,
  hostTotalBytes: number | null,
  formatBytes: (bytes: number) => string,
) {
  if (sessionBytes !== null && hostUsedBytes !== null && hostTotalBytes !== null) {
    return msg`Sessions use ${{ usage: formatBytes(sessionBytes) }} (${{ used: formatBytes(hostUsedBytes) }} of ${{ total: formatBytes(hostTotalBytes) }} system RAM).`;
  }
  if (sessionBytes !== null) {
    return msg`Sessions use ${{ usage: formatBytes(sessionBytes) }}.`;
  }
  if (hostUsedBytes !== null && hostTotalBytes !== null) {
    return msg`${{ used: formatBytes(hostUsedBytes) }} of ${{ total: formatBytes(hostTotalBytes) }} system RAM used. Per-session breakdown is unavailable on this machine.`;
  }
  return msg("Per-session memory breakdown is unavailable on this machine.");
}
