import { useAtomValue } from "@effect/atom-react";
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
import { msg } from "gt-i18n";
import { type ReactNode, useCallback, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";

const NO_THREAD = Atom.make(null);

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
  const configs = useAtomValue(environmentServerConfigsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(() => {
    setRefreshing(true);
    for (const [environmentId] of configs) {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) continue;
      if (presentations.get(environmentId)?.connection.phase !== "connected") continue;
      appAtomRegistry.refresh(serverEnvironment.hostResources({ environmentId, input: {} }));
    }
    setTimeout(() => setRefreshing(false), 300);
  }, [configs, presentations, selectedEnvironmentIds]);

  return { refreshing, refresh };
}

export function useUsageMemoryBlocks(input: {
  readonly enabled: boolean;
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
}): ReadonlyArray<{ readonly key: string; readonly node: ReactNode }> {
  const theme = useTheme();
  const m = useMessages();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);

  const connected = input.enabled
    ? [...configs].flatMap(([environmentId, config]) => {
        if (
          input.selectedEnvironmentIds !== null &&
          !input.selectedEnvironmentIds.has(environmentId)
        ) {
          return [];
        }
        if (presentations.get(environmentId)?.connection.phase !== "connected") return [];
        return [{ environmentId, label: config.environment.label, pressure: config.hostPressure }];
      })
    : [];

  const key = connected.map((entry) => entry.environmentId).join("\n");
  const resourceMap = useAtomValue(hostResourcesBatchAtom(key));

  if (!input.enabled) return [];

  if (connected.length === 0) {
    return [
      {
        key: "memory:empty",
        node: (
          <Text
            fontSize={16}
            color={theme.secondary}
            textAlign="center"
            numberOfLines={0}
            layout={{ paddingTop: 64, paddingBottom: 64 }}
          >
            {m(msg("Connect an environment to see memory usage."))}
          </Text>
        ),
      },
    ];
  }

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

  const blocks: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (summary.environments.length > 1 && summary.totalSessionBytes !== null) {
    blocks.push({
      key: "memory:total",
      node: (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0} layout={{ paddingTop: 12 }}>
          {m(
            msg`Sessions use ${{ usage: formatBytes(summary.totalSessionBytes) }} across connected machines.`,
          )}
        </Text>
      ),
    });
  }

  for (const entry of summary.environments) {
    blocks.push({
      key: `memory:${entry.environmentId}`,
      node: <MachineMemoryBlock entry={entry} />,
    });
  }

  return blocks;
}

function MachineMemoryBlock(props: { readonly entry: EnvironmentMemorySummary }) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const showLoading = entry.loading && entry.sessionBytes === null && entry.hostTotalBytes === null;

  return (
    <View layout={{ gap: 8, paddingTop: 12 }}>
      <Text fontSize={15} color={theme.secondary} layout={{ paddingLeft: 20 }}>
        {m(memoryUsageTitle(entry.label))}
      </Text>
      <View
        layout={{ overflow: "hidden", padding: 16, gap: 10 }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
          {showLoading
            ? m(msg("Measuring memory..."))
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
          <View layout={{ gap: 8 }}>
            {entry.topAgents.map((agent, index) => (
              <MemoryAgentRow
                key={agent.threadId ?? `${agent.agent}:${index}`}
                environmentId={entry.environmentId}
                agent={agent}
              />
            ))}
          </View>
        ) : !showLoading && entry.sessionBytes === 0 ? (
          <Text fontSize={13} color={theme.secondary}>
            {m(msg("No active agent sessions."))}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function MemoryAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
}) {
  const theme = useTheme();
  const m = useMessages();
  const threadId = props.agent.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const thread = useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadShells.quietThreadShellAtom(threadRef),
  );
  const name =
    thread?.title ??
    (threadId === null ? m(msg`${{ agent: props.agent.agent }} (shared)`) : props.agent.agent);

  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Text fontSize={14} color={theme.primary} numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}>
        {name}
      </Text>
      <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
        {formatBytes(props.agent.memoryBytes)}
      </Text>
    </View>
  );
}
