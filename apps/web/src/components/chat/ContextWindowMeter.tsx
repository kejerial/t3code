import { T, useGT, useMessages } from "gt-react";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  formatContextWindowCompactionMessage,
  formatContextWindowCost,
  resolveContextBarFill,
} from "./ContextWindowMeter.logic";
import { Minimize2Icon } from "lucide-react";
import { composerFloatingLayerProps } from "./composerEventScope";

function formatPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  if (value < 10) {
    return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  }
  return `${Math.round(value)}%`;
}

export function ContextWindowMeter(props: {
  usage: ContextWindowSnapshot;
  modelDisplayName?: string | null;
  onCompact?: (() => void) | undefined;
  compactDisabled?: boolean | undefined;
  compactDisabledReason?: string | null | undefined;
  /** "bar" renders a full-width strip above the prompt instead of the footer ring. */
  variant?: "ring" | "bar";
}) {
  const { usage, modelDisplayName, onCompact, compactDisabled, compactDisabledReason } = props;
  const gt = useGT();
  const formattingLocale = useFormattingLocale();
  const messages = useMessages();
  const barFill = props.variant === "bar" ? resolveContextBarFill(usage) : null;
  const usedPercentage = formatPercentage(usage.usedPercentage);
  const normalizedPercentage = Math.max(0, Math.min(100, usage.usedPercentage ?? 0));
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - normalizedPercentage / 100);
  const totalProcessedTokens = usage.totalProcessedTokens ?? null;
  const showTotalProcessed = totalProcessedTokens !== null && totalProcessedTokens > 0;
  const isOverloaded = normalizedPercentage > 90;
  const usageColor = isOverloaded
    ? "var(--color-error)"
    : "color-mix(in oklab, var(--color-muted-foreground) 72%, transparent)";

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={onCompact ? 150 : 0}
        render={
          barFill ? (
            <button
              type="button"
              data-chat-context-bar="true"
              className="group/context-bar flex w-full cursor-default items-center gap-2 rounded-sm text-left text-3xs text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              aria-label={
                barFill.limitIsCompact
                  ? gt`Context ${{ percent: Math.round(barFill.share * 100) }}% of compact limit used`
                  : gt`Context ${{ percent: Math.round(barFill.share * 100) }}% of window used`
              }
            >
              <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted/60">
                <span
                  className={cn(
                    "block h-full rounded-full transition-[width,background-color] duration-500 ease-out motion-reduce:transition-none",
                    barFill.tone === "danger"
                      ? "bg-destructive"
                      : barFill.tone === "warn"
                        ? "bg-warning"
                        : "bg-success",
                  )}
                  style={{ width: `${barFill.share * 100}%` }}
                />
              </span>
              <span className="shrink-0">
                {formatContextWindowTokens(usage.usedTokens, formattingLocale)} /{" "}
                {formatContextWindowTokens(barFill.limit, formattingLocale)}
                {barFill.limitIsCompact ? " compact" : ""} ({Math.round(barFill.share * 100)}%)
              </span>
            </button>
          ) : (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              className="size-7"
              aria-label={
                usage.maxTokens !== null && usedPercentage
                  ? gt`Context window ${{ percent: usedPercentage }} used`
                  : gt`Context window ${{ tokens: formatContextWindowTokens(usage.usedTokens, formattingLocale) }} tokens used`
              }
            >
              <span className="relative flex size-5 items-center justify-center">
                <svg
                  viewBox="0 0 24 24"
                  className="-rotate-90 absolute inset-0 size-full transform-gpu mx-0!"
                  aria-hidden="true"
                >
                  <circle
                    cx="12"
                    cy="12"
                    r={radius}
                    fill="none"
                    className="stroke-muted-foreground/24"
                    strokeWidth="3"
                  />
                  <circle
                    cx="12"
                    cy="12"
                    r={radius}
                    fill="none"
                    stroke={usageColor}
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={dashOffset}
                    className="transition-[stroke-dashoffset,stroke] duration-500 ease-out motion-reduce:transition-none"
                  />
                </svg>
              </span>
            </Button>
          )
        }
      />
      <PopoverPopup
        {...composerFloatingLayerProps}
        tooltipStyle
        side="top"
        align="end"
        padding="none"
        width="sm"
        className="text-left whitespace-normal"
      >
        <div className="flex flex-col gap-2 p-(--floating-content-inset)">
          <div className="flex items-center justify-between gap-3">
            <div className="font-medium text-muted-foreground text-xs">
              <T>Context Window</T>
            </div>
            {usage.maxTokens !== null && usedPercentage ? (
              <div className="text-secondary-label text-2xs tabular-nums">
                <span>{usedPercentage}</span>
                <span className="mx-1">·</span>
                <span>
                  {formatContextWindowTokens(usage.usedTokens, formattingLocale)}/
                  {formatContextWindowTokens(usage.maxTokens ?? null, formattingLocale)}
                </span>
              </div>
            ) : (
              <div className="text-secondary-label text-2xs tabular-nums">
                {formatContextWindowTokens(usage.usedTokens, formattingLocale)}
              </div>
            )}
          </div>
          {usage.maxTokens !== null ? (
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(normalizedPercentage)}
              aria-label={gt`Context window usage`}
            >
              <div
                className="h-full rounded-full transition-[width,background-color] duration-500 ease-out motion-reduce:transition-none"
                style={{ width: `${normalizedPercentage}%`, backgroundColor: usageColor }}
              />
            </div>
          ) : null}
          {showTotalProcessed ? (
            <div className="flex items-center justify-between gap-3 text-2xs leading-4">
              <span className="text-secondary-label">
                <T>Total processed</T>
              </span>
              <span className="font-medium tabular-nums text-secondary-label">
                {formatContextWindowTokens(totalProcessedTokens, formattingLocale)}
              </span>
            </div>
          ) : null}
          {usage.cost != null ? (
            <div className="flex items-center justify-between gap-3 text-2xs leading-4">
              <span className="text-secondary-label">
                <T>Cost</T>
              </span>
              <span className="font-medium tabular-nums text-secondary-label">
                {formatContextWindowCost(usage.cost)}
              </span>
            </div>
          ) : null}
          {usage.compactsAutomatically ? (
            <div className="mt-1 text-pretty text-secondary-label text-2xs font-medium">
              {formatContextWindowCompactionMessage(
                modelDisplayName,
                usage.autoCompactThreshold,
                messages,
                formattingLocale,
              )}
            </div>
          ) : null}
          {onCompact ? (
            <>
              <Button
                size="xs"
                variant="outline"
                className="mt-1 w-full justify-center"
                disabled={compactDisabled}
                onClick={onCompact}
              >
                <Minimize2Icon aria-hidden="true" />
                <T>Compact context</T>
              </Button>
              {compactDisabled && compactDisabledReason ? (
                <div className="text-pretty text-secondary-label text-2xs">
                  {compactDisabledReason}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
