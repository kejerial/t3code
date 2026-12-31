import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canHideHostPressureUntilClear,
  type EnvironmentMemorySummary,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  hostPressureExplanation,
  hostPressureSummary,
  hostPressureTitle,
  macOSMemoryMessage,
  memoryUsageSummaryText,
  memoryUsageTitle,
  shownHostPressureKinds,
  summarizeEnvironmentMemory,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import { percentOf, summarizeHostStorage } from "@t3tools/client-runtime/host-storage";
import { hostReportsMoveBlockers, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_PRESSURE_KINDS,
  hostPressureRanking,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type HostPressureLevel,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages, plural, part } from "gt-react";
import {
  CalendarClockIcon,
  CircleCheckIcon,
  ClockIcon,
  CpuIcon,
  MemoryStickIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { memo, useContext, useId, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../../state/threadHandoff";
import { textDirection } from "../../textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useForceStopThread } from "../chat/useForceStopThread";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

type GT = ReturnType<typeof useGT>;
type ConnectedEnvironment = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure | undefined;
};
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pressure: HostPressure;
  /** Visible warnings, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "t3code:host-pressure-dismissals";

const hostResourcesBatchAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const ids = environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[]);
    return new Map<
      EnvironmentId,
      { readonly resources: HostResourcesSnapshot | null; readonly loading: boolean }
    >(
      ids.map((environmentId) => {
        const result = get(serverEnvironment.liveHostResources({ environmentId, input: {} }));
        return [
          environmentId,
          {
            resources: result._tag === "Success" ? result.value : null,
            loading: result._tag === "Initial" || result.waiting,
          },
        ] as const;
      }),
    );
  }),
);

export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const m = useMessages();
  const dismissLabelId = useId();
  const registry = useContext(RegistryContext);
  const configs = useServerConfigs();
  const pressures = useAtomValue(environmentHostPressureAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  const [open, setOpen] = useState(false);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);

  const connected: Array<ConnectedEnvironment> = [];
  const strained: Array<Strained> = [];
  for (const [environmentId, config] of configs) {
    // A disconnected machine's last sample is stale, not a current warning.
    const isConnected = presentations.get(environmentId)?.connection.phase === "connected";
    if (!isConnected) continue;
    const pressure = pressures.get(environmentId);
    connected.push({ environmentId, label: config.environment.label, pressure });
    if (pressure === undefined) continue;
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    if (kinds.length > 0) {
      strained.push({ environmentId, label: config.environment.label, pressure, kinds });
    }
  }

  if (connected.length === 0) return null;

  const hasWarning = strained.length > 0;
  const only = strained.length === 1 ? strained[0]! : null;
  // One icon in the footer utility row, so warnings never shift the thread list above.
  const fullTitle = hasWarning
    ? m(
        only === null
          ? hostPressureSummary(strained)
          : hostPressureTitle(only.kinds[0]!, only.label),
      )
    : gt`Memory usage`;

  const refreshResources = () => {
    for (const entry of connected) {
      registry.refresh(
        serverEnvironment.liveHostResources({ environmentId: entry.environmentId, input: {} }),
      );
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      refreshResources();
    }
  };

  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) => {
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
    setOpen(false);
  };
  const canHideUntilClear = canHideHostPressureUntilClear(strained);

  return (
    <SidebarMenuItem className="ms-auto shrink-0 [&+[data-sidebar-update]]:ms-0 @max-[14.5rem]:[&+[data-sidebar-update]]:-ms-0.5">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={fullTitle}
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                />
              }
            />
          }
          label={fullTitle}
        >
          {hasWarning ? (
            <span className="inline-flex text-warning-foreground">
              <TriangleAlertIcon className="size-4" />
            </span>
          ) : (
            <MemoryStickIcon className="size-4" />
          )}
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          {!open ? null : hasWarning ? (
            <StrainedDetails
              strained={strained}
              only={only}
              canHideUntilClear={canHideUntilClear}
              dismissLabelId={dismissLabelId}
              onHide={hide}
            />
          ) : (
            <MemoryUsageDetails connected={connected} onRefresh={refreshResources} />
          )}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

type ResourceTone = "error" | "warning" | null;

const toneOf = (level: HostPressureLevel | undefined): ResourceTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function MachineResourceRow(props: {
  readonly label: string;
  readonly fill: number | null;
  readonly tone: ResourceTone;
  readonly value: string;
  readonly ariaValue?: string;
}) {
  const gt = useGT();
  const { label, fill, tone, value, ariaValue = value } = props;
  return (
    <div
      aria-label={gt`${{ label }}: ${{ value: ariaValue }}`}
      className="col-span-3 grid h-6 grid-cols-subgrid items-center"
    >
      <span className="max-w-28 truncate text-muted-foreground">{label}</span>
      {fill !== null ? (
        <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
          {fill > 0 ? (
            <span
              data-tone={tone ?? "default"}
              className={cn(
                "absolute inset-y-0 left-0 rounded-full forced-colors:bg-[Highlight]",
                tone === "error"
                  ? "bg-error"
                  : tone === "warning"
                    ? "bg-warning"
                    : "bg-muted-foreground",
              )}
              style={{ width: `max(${fill}%, 6px)` }}
            />
          ) : null}
        </span>
      ) : null}
      <span
        className={cn(
          "text-end font-medium whitespace-nowrap tabular-nums",
          fill === null && "col-span-2",
          tone === "error"
            ? "text-error-foreground"
            : tone === "warning"
              ? "text-warning-foreground"
              : fill === null
                ? "text-muted-foreground"
                : "text-foreground/80",
        )}
      >
        {value}
      </span>
    </div>
  );
}

function MachineResourcesSection(props: {
  readonly resources: HostResourcesSnapshot | null;
  readonly pressure: HostPressure | undefined;
  readonly showHeader?: boolean;
}) {
  const gt = useGT();
  const { resources, pressure, showHeader = true } = props;
  if (resources === null) return null;

  const usedMemory = Math.max(0, resources.totalMemoryBytes - resources.availableMemoryBytes);
  const storage = summarizeHostStorage(resources);
  const cpuTone = toneOf(pressure?.cpu);
  const memoryTone = toneOf(pressure?.memory);
  const diskTone = toneOf(pressure?.disk);
  const ioTone = toneOf(pressure?.io);
  const cpuFill = resources.cpuUtilization === null ? null : percentOf(resources.cpuUtilization);
  const memoryFill =
    resources.totalMemoryBytes > 0 ? percentOf(usedMemory / resources.totalMemoryBytes) : null;

  return (
    <div className={showHeader ? "mt-2.5 border-t border-border/60 pt-2" : "mt-1.5"}>
      {showHeader ? (
        <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <CpuIcon className="size-3.5 shrink-0" aria-hidden />
          <span>
            <T>Machine</T>
          </span>
        </div>
      ) : null}
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        <MachineResourceRow
          label={gt({ context: "machine load row label" })`CPU`}
          fill={cpuFill}
          tone={cpuTone}
          value={cpuFill === null ? gt`Unavailable` : `${cpuFill}%`}
        />
        <MachineResourceRow
          label={gt({ context: "machine load row label" })`Memory`}
          fill={memoryFill}
          tone={memoryTone}
          value={`${formatBytes(usedMemory)} / ${formatBytes(resources.totalMemoryBytes)}`}
        />
        {storage !== null ? (
          <MachineResourceRow
            label={gt({ context: "machine load row label" })`Disk`}
            fill={storage.primary.usedPercent}
            tone={diskTone}
            value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
          />
        ) : null}
        {ioTone !== null ? (
          <MachineResourceRow
            label={gt({ context: "machine load row label" })`Disk I/O`}
            fill={null}
            tone={ioTone}
            value={
              ioTone === "error"
                ? gt({ context: "disk I/O wait time" })`High wait time`
                : gt({ context: "disk I/O wait time" })`Elevated wait time`
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function StrainedDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly only: Strained | null;
  readonly canHideUntilClear: boolean;
  readonly dismissLabelId: string;
  readonly onHide: (choice: HostPressureHide) => void;
}) {
  const { strained, only, canHideUntilClear, dismissLabelId, onHide } = props;
  const key = strained.map((entry) => entry.environmentId).join("\n");
  const resourceMap = useAtomValue(hostResourcesBatchAtom(key));

  return (
    <>
      {only === null ? (
        <MachinesDetails strained={strained} resourceMap={resourceMap} />
      ) : (
        <>
          <KindExplanations kinds={only.kinds} pressure={only.pressure} machineName={only.label} />
          <MachineResourcesSection
            resources={resourceMap.get(only.environmentId)?.resources ?? null}
            pressure={only.pressure}
          />
          <AgentList environmentId={only.environmentId} pressure={only.pressure} />
        </>
      )}
      <div
        role="group"
        aria-labelledby={dismissLabelId}
        className="mt-3 border-t border-border/60 pt-2"
      >
        <p id={dismissLabelId} className="text-xs text-muted-foreground">
          <T>Dismiss notice</T>
        </p>
        <div className="-mx-2 mt-1 flex flex-col">
          {canHideUntilClear ? (
            <Button variant="ghost" size="compact" onClick={() => onHide("untilClear")}>
              <CircleCheckIcon />
              <span className="me-auto">
                <T>Until it clears</T>
              </span>
            </Button>
          ) : null}
          <Button variant="ghost" size="compact" onClick={() => onHide("hour")}>
            <ClockIcon />
            <span className="me-auto">
              <T>For 1 hour</T>
            </span>
          </Button>
          <Button variant="ghost" size="compact" onClick={() => onHide("tomorrow")}>
            <CalendarClockIcon />
            <span className="me-auto">
              <T>Until tomorrow</T>
            </span>
          </Button>
        </div>
      </div>
    </>
  );
}

function MemoryUsageDetails(props: {
  readonly connected: ReadonlyArray<ConnectedEnvironment>;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const key = props.connected.map((entry) => entry.environmentId).join("\n");
  const resourceMap = useAtomValue(hostResourcesBatchAtom(key));
  const pressureByEnv = new Map(
    props.connected.map((entry) => [entry.environmentId, entry.pressure] as const),
  );
  const summary = summarizeEnvironmentMemory(
    props.connected.map((entry) => {
      const state = resourceMap.get(entry.environmentId);
      return {
        environmentId: entry.environmentId,
        label: entry.label,
        resources: state?.resources ?? null,
        pressure: entry.pressure,
        loading: state?.loading ?? true,
      };
    }),
  );
  const only = summary.environments.length === 1 ? summary.environments[0]! : null;
  const heading = m(memoryUsageTitle(only?.label ?? null));

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <PopoverTitle>
          <span className="wrap-anywhere">{heading}</span>
        </PopoverTitle>
        <Button
          variant="ghost"
          size="icon-xs"
          type="button"
          aria-label={gt`Refresh memory usage`}
          disabled={summary.anyLoading}
          onClick={props.onRefresh}
        >
          <RefreshCwIcon className="size-3.5" />
        </Button>
      </div>
      {only !== null ? (
        <>
          <MachineResourcesSection
            resources={resourceMap.get(only.environmentId)?.resources ?? null}
            pressure={pressureByEnv.get(only.environmentId)}
          />
          <SingleMachineMemoryDetails
            entry={only}
            hasMachineSection={resourceMap.get(only.environmentId)?.resources !== null}
          />
        </>
      ) : (
        <>
          <p className="mt-1 max-w-64 text-2xs text-muted-foreground">
            {summary.totalSessionBytes !== null ? (
              gt`Sessions use ${{ usage: formatBytes(summary.totalSessionBytes) }} across connected machines.`
            ) : summary.anyLoading ? (
              <T>Measuring memory...</T>
            ) : (
              <T>Per-session memory breakdown is unavailable.</T>
            )}
          </p>
          {summary.environments.map((entry) => (
            <section key={entry.environmentId} className="mt-3 border-t border-border/60 pt-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <CpuIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <p className="truncate text-xs font-medium">{entry.label}</p>
                </div>
                {entry.sessionBytes !== null ? (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {formatBytes(entry.sessionBytes)}
                  </span>
                ) : null}
              </div>
              <MachineResourcesSection
                resources={resourceMap.get(entry.environmentId)?.resources ?? null}
                pressure={pressureByEnv.get(entry.environmentId)}
                showHeader={false}
              />
              <SingleMachineMemoryDetails entry={entry} compact />
            </section>
          ))}
        </>
      )}
    </div>
  );
}

function SingleMachineMemoryDetails(props: {
  readonly entry: EnvironmentMemorySummary;
  readonly compact?: boolean;
  readonly hasMachineSection?: boolean;
}) {
  const m = useMessages();
  const { entry } = props;
  const showLoading = entry.loading && entry.sessionBytes === null && entry.hostTotalBytes === null;

  return (
    <div className={props.hasMachineSection ? "mt-2 border-t border-border/60 pt-2" : undefined}>
      <p className="mt-1 max-w-64 text-2xs text-muted-foreground">
        {showLoading ? (
          <T>Measuring memory...</T>
        ) : (
          m(
            memoryUsageSummaryText(
              entry.sessionBytes,
              entry.hostUsedBytes,
              entry.hostTotalBytes,
              formatBytes,
            ),
          )
        )}
      </p>
      {entry.topAgents.length > 0 ? (
        <ul className="mt-2 flex flex-col gap-1">
          {entry.topAgents.map((agent, index) => (
            <HostPressureAgentRow
              key={agent.threadId ?? `${agent.agent}:${index}`}
              environmentId={entry.environmentId}
              agent={agent}
              rankedBy="memory"
            />
          ))}
        </ul>
      ) : !showLoading && entry.sessionBytes === 0 ? (
        <p
          className={
            props.compact
              ? "mt-1 text-2xs text-muted-foreground"
              : "mt-2 text-xs text-muted-foreground"
          }
        >
          <T>No active agent sessions.</T>
        </p>
      ) : null}
    </div>
  );
}

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
}) {
  const m = useMessages();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      <PopoverTitle>
        <span className="wrap-anywhere">{m(hostPressureTitle(kind, props.machineName))}</span>
      </PopoverTitle>
      <p className="mt-1 max-w-64 text-2xs text-muted-foreground">
        {m(hostPressureExplanation(kind, props.pressure, formatBytes))}
      </p>
    </div>
  ));
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: {
  readonly strained: ReadonlyArray<Strained>;
  readonly resourceMap: ReadonlyMap<
    EnvironmentId,
    { readonly resources: HostResourcesSnapshot | null; readonly loading: boolean }
  >;
}) {
  const m = useMessages();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section key={entry.environmentId} className="mt-3 border-t border-border/60 pt-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <CpuIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <p dir="auto" className="truncate text-xs font-medium">
              {entry.label}
            </p>
          </div>
          {kinds.length > 1 ? (
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {entry.kinds.map((kind) => m(hostPressureTitle(kind, null))).join(" · ")}
            </p>
          ) : null}
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <p className="mt-1 text-2xs text-muted-foreground">
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
            </p>
          ) : null}
          <MachineResourcesSection
            resources={props.resourceMap.get(entry.environmentId)?.resources ?? null}
            pressure={entry.pressure}
            showHeader={false}
          />
          <AgentList environmentId={entry.environmentId} pressure={entry.pressure} />
        </section>
      ))}
    </>
  );
}

function AgentList(props: {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
}) {
  const rankedBy = hostPressureRanking(props.pressure);
  if (props.pressure.heaviestAgents.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1">
      {props.pressure.heaviestAgents.map((agent, index) => (
        <HostPressureAgentRow
          key={agent.threadId ?? `${agent.agent}:${index}`}
          environmentId={props.environmentId}
          agent={agent}
          rankedBy={rankedBy}
        />
      ))}
    </ul>
  );
}

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: GT,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : gt`${plural(
        { count: agent.cpuCores },
        {
          one: part`${{ count: agent.cpuCores }} core`,
          other: part`${{ count: agent.cpuCores }} cores`,
        },
      )}`;
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadId = props.agent.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  const forceStop = useForceStopThread(props.environmentId);
  const reportsBlockers = hostReportsMoveBlockers(useServerConfigs().get(props.environmentId));
  const canMove =
    useAtomValue(canMoveThreadsAtom(props.environmentId)) &&
    reportsBlockers &&
    thread !== null &&
    threadCanMoveNow(thread);
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  return (
    <li className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-0.5 text-xs">
      {threadRef === null ? (
        <span dir="auto" className="min-w-0 flex-1 truncate">
          {name}
        </span>
      ) : (
        <span className="min-w-18 flex-1 truncate *:max-w-full">
          <InlineButton
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <span dir={textDirection(name)} className="truncate">
              {name}
            </span>
          </InlineButton>
        </span>
      )}
      <span className="shrink-0 text-muted-foreground tabular-nums">
        {hostPressureAgentUsage(gt, props.agent, props.rankedBy)}
      </span>
      {threadRef !== null && canMove ? (
        <PopoverClose
          render={<InlineButton tone="muted" />}
          onClick={() => openThreadHandoffDialog(threadRef)}
        >
          <T>Move</T>
        </PopoverClose>
      ) : null}
      {threadId !== null && forceStop.canForceStop ? (
        <InlineButton
          tone="muted"
          disabled={forceStop.stoppingThreadId === threadId}
          onClick={() => void forceStop.forceStopThread(threadId)}
        >
          {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
        </InlineButton>
      ) : null}
    </li>
  );
}
