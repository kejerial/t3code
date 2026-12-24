import {
  backgroundCompactionDescription,
  sessionRolloverDescription,
} from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  DEFAULT_SESSION_ROLLOVER_COMPACTION_THRESHOLD,
  DEFAULT_SESSION_ROLLOVER_RUN_THRESHOLD,
  MAX_SESSION_ROLLOVER_COMPACTION_THRESHOLD,
  MAX_SESSION_ROLLOVER_RUN_THRESHOLD,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt } from "../../ui/uikit.ts";
import { Note, SettingsPage, ToggleRow } from "./controls.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled";

const updateSettings = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
    environmentId,
    input: { patch },
  });

function useConnectedEnvironments(): ReadonlyArray<LabsEnvironment> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const environments: LabsEnvironment[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected" || presentation.serverConfig === null) {
      continue;
    }
    environments.push({
      environmentId,
      label: presentation.entry.target.label,
      config: presentation.serverConfig,
    });
  }
  return environments;
}

/** apps/mobile's Labs page: per-machine betas, each machine's own setting deciding. */
export function LabsScreen() {
  const m = useMessages();
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const noticeDismissed = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  const groupTint = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const environments = useConnectedEnvironments();
  const threadGroups = environments.filter(
    (entry) => entry.config.environment.capabilities.threadGroups,
  );
  const fastCheckout = environments.filter(
    (entry) => entry.config.environment.capabilities.fastWorktreeCheckout === true,
  );
  const oldToolCalls = environments.filter(
    (entry) => entry.config.environment.capabilities.deleteOldToolCalls === true,
  );
  return (
    <SettingsPage>
      {preferencesLoaded && !noticeDismissed ? <LabsNotice key="labs-notice" /> : null}
      <GroupedSection
        key="sidebar"
        title={m(msg("Sidebar"))}
        footer={m(
          msg(
            "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Boring sidebar (group by project)"))}
          value={boringSidebarEnabled}
          onChange={(value) => void savePreferences({ boringSidebarEnabled: value })}
        />
        <ToggleRow
          title={m(msg("Group color background"))}
          value={groupTint}
          onChange={(value) => void savePreferences({ sidebarThreadGroupTint: value })}
        />
      </GroupedSection>
      {threadGroups.length === 0 ? null : (
        <GroupedSection
          key="groups"
          title={m(msg`Beta: ${{ feature: m(msg("Thread groups")) }}`)}
          footer={m(
            Platform.OS === "ios"
              ? msg(
                  "Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.",
                )
              : msg(
                  "Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.",
                ),
          )}
        >
          {threadGroups.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="threadGroupsEnabled"
            />
          ))}
        </GroupedSection>
      )}
      {fastCheckout.length === 0 ? null : (
        <GroupedSection
          key="checkout"
          title={m(msg`Beta: ${{ feature: m(msg("Fast worktree checkout")) }}`)}
          footer={m(
            msg(
              "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
            ),
          )}
        >
          {fastCheckout.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="fastWorktreeCheckout"
            />
          ))}
        </GroupedSection>
      )}
      {oldToolCalls.length === 0 ? null : (
        <GroupedSection
          key="old-tool-calls"
          title={m(msg`Beta: ${{ feature: m(msg("Delete old tool calls")) }}`)}
          footer={m(
            msg(
              "Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.",
            ),
          )}
        >
          {oldToolCalls.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="deleteOldToolCalls"
            />
          ))}
        </GroupedSection>
      )}
      {environments.length === 0 ? null : (
        <GroupedSection
          key="compaction"
          title={m(msg`Beta: ${{ feature: m(msg("Background compaction")) }}`)}
          footer={m(backgroundCompactionDescription)}
        >
          {environments.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="backgroundCompactionEnabled"
            />
          ))}
        </GroupedSection>
      )}
      {environments.length === 0 ? null : (
        <GroupedSection
          key="session-rollover"
          title={m(msg`Beta: ${{ feature: m(msg("Automatic session rollover")) }}`)}
          footer={m(sessionRolloverDescription)}
        >
          {environments.map((entry) => (
            <SessionRolloverMachineRows key={entry.environmentId} environment={entry} />
          ))}
        </GroupedSection>
      )}
      {environments.length === 0 ? (
        <Note key="empty">{m(msg("Connect an environment to try its betas."))}</Note>
      ) : null}
    </SettingsPage>
  );
}

function LabsNotice() {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 12,
        paddingTop: 12,
        paddingBottom: 12,
        paddingLeft: 14,
        paddingRight: 6,
        borderWidth: 1,
      }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      <View layout={{ paddingTop: 2 }}>
        <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
      </View>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.warningForeground} numberOfLines={0}>
          {m(msg("These are EXPERIMENTAL features."))}
        </Text>
        <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
          {m(msg("Things here can break, change and disappear at any point"))}
        </Text>
      </View>
      <Pressable
        onPress={() => void savePreferences({ labsWarningAccepted: true })}
        layout={{
          width: 40,
          height: 40,
          marginTop: -10,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="xmark" size={14} color={theme.warningForeground} />
      </Pressable>
    </View>
  );
}

function MachineBetaRow(props: {
  readonly environment: LabsEnvironment;
  readonly setting: MachineBetaSetting;
}) {
  const { environment, setting } = props;
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const managed = isManagedSettingPath(policy, setting);
  return (
    <ToggleRow
      title={environment.label}
      {...(managed
        ? {
            description: m(msg`Managed by ${{ organization: policy?.organization }}.`),
          }
        : {})}
      value={environment.config.settings[setting] === true}
      disabled={managed || !writable}
      onChange={(value) => updateSettings(environment.environmentId, { [setting]: value })}
    />
  );
}

function clampThreshold(value: number, max: number): number {
  return Math.max(1, Math.min(max, Math.round(value)));
}

function SessionRolloverMachineRows(props: { readonly environment: LabsEnvironment }) {
  const { environment } = props;
  const m = useMessages();
  const theme = useTheme();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const enabled = environment.config.settings.sessionRolloverEnabled === true;
  const enabledManaged = isManagedSettingPath(policy, "sessionRolloverEnabled");
  const runManaged = isManagedSettingPath(policy, "sessionRolloverRunThreshold");
  const compactionManaged = isManagedSettingPath(policy, "sessionRolloverCompactionThreshold");
  const runThreshold =
    environment.config.settings.sessionRolloverRunThreshold ??
    DEFAULT_SESSION_ROLLOVER_RUN_THRESHOLD;
  const compactionThreshold =
    environment.config.settings.sessionRolloverCompactionThreshold ??
    DEFAULT_SESSION_ROLLOVER_COMPACTION_THRESHOLD;

  return (
    <View>
      <ToggleRow
        title={environment.label}
        {...(enabledManaged
          ? {
              description: m(msg`Managed by ${{ organization: policy?.organization }}.`),
            }
          : {})}
        value={enabled}
        disabled={enabledManaged || !writable}
        onChange={(value) =>
          updateSettings(environment.environmentId, { sessionRolloverEnabled: value })
        }
      />
      {enabled ? (
        <>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 52,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 8,
              paddingBottom: 8,
            }}
          >
            <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
              {m(msg("Rollover run threshold"))}
            </Text>
            <RolloverThresholdField
              title={m(msg("Rollover run threshold"))}
              value={runThreshold}
              max={MAX_SESSION_ROLLOVER_RUN_THRESHOLD}
              disabled={runManaged || !writable}
              onValueChange={(value) =>
                updateSettings(environment.environmentId, { sessionRolloverRunThreshold: value })
              }
            />
          </View>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 52,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 8,
              paddingBottom: 8,
            }}
          >
            <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
              {m(msg("Rollover compaction threshold"))}
            </Text>
            <RolloverThresholdField
              title={m(msg("Rollover compaction threshold"))}
              value={compactionThreshold}
              max={MAX_SESSION_ROLLOVER_COMPACTION_THRESHOLD}
              disabled={compactionManaged || !writable}
              onValueChange={(value) =>
                updateSettings(environment.environmentId, {
                  sessionRolloverCompactionThreshold: value,
                })
              }
            />
          </View>
        </>
      ) : null}
    </View>
  );
}

function RolloverThresholdField(props: {
  readonly title: string;
  readonly value: number;
  readonly max: number;
  readonly disabled: boolean;
  readonly onValueChange: (value: number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canDecrease = !props.disabled && props.value > 1;
  const canIncrease = !props.disabled && props.value < props.max;
  const enterValue = async () => {
    if (props.disabled) return;
    const raw = await prompt({
      title: props.title,
      initialValue: String(props.value),
      confirmText: m(msg("Save")),
    });
    if (raw === undefined) return;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return;
    const clamped = clampThreshold(parsed, props.max);
    if (clamped !== props.value) props.onValueChange(clamped);
  };
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Pressable
        onPress={() => {
          if (canDecrease) props.onValueChange(clampThreshold(props.value - 1, props.max));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canDecrease ? 1 : 0.4 }}
      >
        <Icon name="minus" size={14} color={theme.foreground} />
      </Pressable>
      <Pressable
        onPress={() => void enterValue()}
        layout={{
          minWidth: 56,
          height: 32,
          paddingLeft: 10,
          paddingRight: 10,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{ background: theme.subtle, cornerRadius: 10, opacity: props.disabled ? 0.5 : 1 }}
      >
        <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
          {String(props.value)}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => {
          if (canIncrease) props.onValueChange(clampThreshold(props.value + 1, props.max));
        }}
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: theme.subtle, cornerRadius: 16, opacity: canIncrease ? 1 : 0.4 }}
      >
        <Icon name="plus" size={14} color={theme.foreground} />
      </Pressable>
    </View>
  );
}
