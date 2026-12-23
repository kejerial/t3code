import { threadRolloverLinks } from "@t3tools/client-runtime/state/session-rollover";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Bidirectional links for threads created by automatic session rollover. */
export function ThreadRolloverCard(props: { readonly thread: EnvironmentThreadShell }) {
  const { rolledOverFrom, rolledOverTo } = threadRolloverLinks(props.thread);
  if (rolledOverFrom === undefined && rolledOverTo === undefined) return null;
  return <ThreadRolloverCardContent thread={props.thread} />;
}

function ThreadRolloverCardContent(props: { readonly thread: EnvironmentThreadShell }) {
  const { thread } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { rolledOverFrom, rolledOverTo } = threadRolloverLinks(thread);

  return (
    <>
      {rolledOverFrom !== undefined ? (
        <View
          layout={{ gap: 8, padding: 12, borderWidth: 1 }}
          style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
        >
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {m(msg`Continued from Part ${{ part: rolledOverFrom.part }}`)}
          </Text>
          <Button
            label={m(msg("View previous thread"))}
            icon="arrow.up.right"
            compact
            onPress={() =>
              navigation.push("Thread", {
                environmentId: thread.environmentId,
                threadId: rolledOverFrom.threadId,
                title: "",
                subtitle: "",
              })
            }
          />
        </View>
      ) : null}
      {rolledOverTo !== undefined ? (
        <View
          layout={{ gap: 8, padding: 12, borderWidth: 1 }}
          style={{ background: theme.screen, borderColor: theme.borderSubtle, cornerRadius: 12 }}
        >
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {m(msg("This thread rolled over to a fresh session"))}
          </Text>
          <Button
            label={m(msg("Open new thread"))}
            icon="arrow.up.right"
            compact
            onPress={() =>
              navigation.push("Thread", {
                environmentId: thread.environmentId,
                threadId: rolledOverTo.threadId,
                title: "",
                subtitle: "",
              })
            }
          />
        </View>
      ) : null}
    </>
  );
}
