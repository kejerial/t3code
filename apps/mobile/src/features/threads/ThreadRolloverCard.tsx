import { threadRolloverLinks } from "@t3tools/client-runtime/state/session-rollover";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/** Bidirectional links for threads created by automatic session rollover. */
export function ThreadRolloverCard({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const openThread = useOpenLinkedThread();
  const { rolledOverFrom, rolledOverTo } = threadRolloverLinks(thread);
  if (rolledOverFrom === undefined && rolledOverTo === undefined) return null;

  return (
    <>
      {rolledOverFrom !== undefined ? (
        <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
          <Text className="text-sm font-t3-bold text-foreground">
            {gt`Continued from Part ${{ part: rolledOverFrom.part }}`}
          </Text>
          <Button
            label={gt`View previous thread`}
            size="compact"
            icon="arrow.up.right"
            onPress={() =>
              openThread({
                environmentId: thread.environmentId,
                threadId: rolledOverFrom.threadId,
              })
            }
          />
        </View>
      ) : null}
      {rolledOverTo !== undefined ? (
        <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
          <Text className="text-sm font-t3-bold text-foreground">
            {gt`This thread rolled over to a fresh session`}
          </Text>
          <Button
            label={gt`Open new thread`}
            size="compact"
            icon="arrow.up.right"
            onPress={() =>
              openThread({
                environmentId: thread.environmentId,
                threadId: rolledOverTo.threadId,
              })
            }
          />
        </View>
      ) : null}
    </>
  );
}
