import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadRolloverLinks } from "@t3tools/client-runtime/state/session-rollover";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, CornerDownRightIcon, HistoryIcon } from "lucide-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type RolloverShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "rolledOverFrom" | "rolledOverTo"
>;

/** Bidirectional links for threads created by automatic session rollover. */
export function useThreadRolloverBannerItems(
  shell: RolloverShell | null | undefined,
): ReadonlyArray<ComposerBannerStackItem> {
  const gt = useGT();
  const navigate = useNavigate();
  if (shell == null) return [];
  const { rolledOverFrom, rolledOverTo } = threadRolloverLinks(shell);
  const items: ComposerBannerStackItem[] = [];
  if (rolledOverFrom !== undefined) {
    const previousRef = scopeThreadRef(shell.environmentId, rolledOverFrom.threadId);
    items.push({
      id: `thread-rollover-from:${shell.id}:${rolledOverFrom.threadId}`,
      variant: "info",
      icon: <HistoryIcon />,
      title: gt`Continued from Part ${{ part: rolledOverFrom.part }}`,
      actions: (
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(previousRef),
            })
          }
        >
          {gt`View previous thread`}
          <ArrowUpRightIcon />
        </Button>
      ),
    });
  }
  if (rolledOverTo !== undefined) {
    const nextRef = scopeThreadRef(shell.environmentId, rolledOverTo.threadId);
    items.push({
      id: `thread-rollover-to:${shell.id}:${rolledOverTo.threadId}`,
      variant: "info",
      icon: <CornerDownRightIcon />,
      title: gt`This thread rolled over to a fresh session`,
      actions: (
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(nextRef),
            })
          }
        >
          {gt`Open new thread`}
          <ArrowUpRightIcon />
        </Button>
      ),
    });
  }
  return items;
}
