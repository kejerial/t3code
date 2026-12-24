import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentMemorySummary,
  memoryUsageSummaryText,
  memoryUsageTitle,
  summarizeEnvironmentMemory,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureAgent,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useContext, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "../settings/components/SettingsSection";

const hostResourcesBatchAtom = Atom.family((environmentIdsKey: string) =>
  Atom.make((get) => {
    const ids = environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[]);
    return new Map<
      EnvironmentId,
      { readonly resources: HostResourcesSnapshot | null; readonly loading: boolean }
    >(
      ids.map((environmentId) => {
        const result = get(serverEnvironment.hostResources({ environmentId, input: {} }));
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

export function useRefreshMemory(selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null) {
  const registry = useContext(RegistryContext);
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(() => {
    setRefreshing(true);
    for (const [environmentId] of configs) {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) continue;
      if (presentations.get(environmentId)?.connection.phase !== "connected") continue;
      registry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
    setTimeout(() => setRefreshing(false), 300);
  }, [configs, presentations, registry, selectedEnvironmentIds]);

  return { refreshing, refresh };
}

export function UsageMemorySection(props: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const configs = useServerConfigs();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);

  const connected = [...configs].flatMap(([environmentId, config]) => {
    if (props.selectedEnvironmentIds !== null && !props.selectedEnvironmentIds.has(environmentId)) {
      return [];
    }
    if (presentations.get(environmentId)?.connection.phase !== "connected") return [];
    return [{ environmentId, label: config.environment.label, pressure: config.hostPressure }];
  });

  const key = connected.map((entry) => entry.environmentId).join("\n");
  const resourceMap = useAtomValue(hostResourcesBatchAtom(key));
  const summary = summarizeEnvironmentMemory(
    connected.map((entry) => {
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

  if (connected.length === 0) {
    return (
      <Text className="py-16 text-center text-base text-foreground-muted">
        {gt`Connect an environment to see memory usage.`}
      </Text>
    );
  }

  return (
    <View className="gap-4">
      {summary.environments.length > 1 && summary.totalSessionBytes !== null ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Sessions use ${{ usage: formatBytes(summary.totalSessionBytes) }} across connected machines.`}
        </Text>
      ) : null}
      {summary.environments.map((entry) => (
        <SettingsSection key={entry.environmentId} title={m(memoryUsageTitle(entry.label))}>
          <MachineMemoryCard entry={entry} />
        </SettingsSection>
      ))}
    </View>
  );
}

function MachineMemoryCard(props: { readonly entry: EnvironmentMemorySummary }) {
  const gt = useGT();
  const m = useMessages();
  const { entry } = props;
  const showLoading = entry.loading && entry.sessionBytes === null && entry.hostTotalBytes === null;

  return (
    <View className="gap-3 px-4 py-3.5">
      <Text className="text-sm text-foreground-muted">
        {showLoading
          ? gt`Measuring memory...`
          : m(
              memoryUsageSummaryText(
                entry.sessionBytes,
                entry.hostUsedBytes,
                entry.hostTotalBytes,
                formatBytes,
              ),
            )}
      </Text>
      {entry.topAgents.length > 0 ? (
        <View className="gap-2">
          {entry.topAgents.map((agent, index) => (
            <MemoryAgentRow
              key={agent.threadId ?? `${agent.agent}:${index}`}
              environmentId={entry.environmentId}
              agent={agent}
            />
          ))}
        </View>
      ) : !showLoading && entry.sessionBytes === 0 ? (
        <Text className="text-sm text-foreground-muted">{gt`No active agent sessions.`}</Text>
      ) : null}
    </View>
  );
}

function MemoryAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
}) {
  const gt = useGT();
  const threadId = props.agent.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text className="shrink-0 text-sm text-foreground-muted tabular-nums">
        {formatBytes(props.agent.memoryBytes)}
      </Text>
    </View>
  );
}
