import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Info, RefreshCw, TriangleAlert } from "lucide-react";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { ProviderIcon } from "./ProviderIcon";
import { ClaudeCodeUsage } from "./ClaudeCodeUsage";

export function ClaudeCodeSubscriptionMenu({
  enabled,
  onEnabledChange,
  connected,
  subscription,
  apiSignIn = connected && !subscription,
  detail,
  catalogMessage,
  onRefresh,
  nativeTools,
  onNativeToolsChange,
}: {
  enabled: boolean;
  onEnabledChange(value: boolean): Promise<unknown>;
  connected: boolean;
  /** Signed in with a Claude subscription rather than per-token billing. */
  subscription: boolean;
  /** Signed in with an API account, even when the CLI is too old to use. */
  apiSignIn?: boolean;
  detail: string;
  catalogMessage?: string;
  onRefresh(): void;
  nativeTools: boolean;
  onNativeToolsChange(value: boolean): Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const enablement = useMutation({ mutationFn: onEnabledChange });
  const nativeToolsChange = useMutation({ mutationFn: onNativeToolsChange });
  return (
    <DropdownMenuSub open={open} onOpenChange={setOpen}>
      <DropdownMenuSubTrigger
        className="gap-2"
        openOnHover
        delay={100}
        closeDelay={150}
        aria-label="Claude Code. Experimental. Open submenu."
      >
        <ProviderIcon providerId="anthropic" />
        <span className="whitespace-nowrap">Claude Code</span>
        <ExperimentalBadge />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-80 max-w-[calc(100vw-1.5rem)] max-h-(--available-height) overflow-y-auto scrollbar-on-hover">
        <DropdownMenuLabel className="flex items-center gap-2">
          Claude Code
          <Tooltip>
            <TooltipTrigger
              aria-label="Billing details"
              className="ml-auto rounded p-1 text-muted-foreground hover:text-foreground"
            >
              <Info className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>
              {apiSignIn
                ? "Billed per token to your API account. Pro Agent also uses Dyad credits."
                : connected
                  ? "Claude subscription limits apply. Pro Agent also uses Dyad credits."
                  : "Billed to the account Claude Code is signed in with. Pro Agent also uses Dyad credits."}
            </TooltipContent>
          </Tooltip>
        </DropdownMenuLabel>
        <p className="px-2 pb-1 text-xs text-muted-foreground">
          Claude Code uses separate chats. Some features may be unavailable.
        </p>
        <DropdownMenuCheckboxItem
          variant="switch"
          closeOnClick={false}
          checked={enabled}
          disabled={enablement.isPending}
          onCheckedChange={(checked) => enablement.mutate(checked)}
        >
          Use Claude Code
        </DropdownMenuCheckboxItem>
        {enablement.error && (
          <p role="alert" className="px-2 py-1 text-xs text-destructive">
            {enablement.error.message}
          </p>
        )}
        {enabled && (
          <>
            <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
              {connected ? (
                <span className="flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-emerald-500"
                  />
                  {subscription
                    ? "Connected · Claude subscription"
                    : "Connected · API billing"}
                </span>
              ) : (
                <span>{detail}</span>
              )}
              <Tooltip>
                <TooltipTrigger
                  aria-label="Refresh connection"
                  onClick={onRefresh}
                  className="ml-auto shrink-0 rounded p-1 hover:bg-accent hover:text-foreground"
                >
                  <RefreshCw className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent>Refresh connection</TooltipContent>
              </Tooltip>
            </div>
            {connected && !subscription && (
              <div
                role="note"
                className="mx-2 my-1.5 flex items-start gap-2 rounded-md bg-amber-100 px-2 py-1.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200"
              >
                <TriangleAlert
                  className="mt-0.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <p>
                  Claude Code is signed in with an API account, not a Claude
                  subscription. Every message is billed per token to that
                  account, and costs can add up quickly.
                </p>
              </div>
            )}
            {connected && subscription && (
              <>
                <DropdownMenuSeparator />
                <ClaudeCodeUsage open={open} />
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              variant="switch"
              closeOnClick={false}
              checked={nativeTools}
              disabled={nativeToolsChange.isPending}
              onCheckedChange={(checked) => nativeToolsChange.mutate(checked)}
              aria-label="Use native Claude Code tools. Experimental."
            >
              <span className="flex items-center gap-2">
                Use native Claude Code tools
                <ExperimentalBadge />
              </span>
            </DropdownMenuCheckboxItem>
            <p className="px-2 pb-1 text-xs text-muted-foreground">
              Agent mode only. Includes Bash, which runs on your machine.
            </p>
            {nativeToolsChange.error && (
              <p role="alert" className="px-2 py-1 text-xs text-destructive">
                {nativeToolsChange.error.message}
              </p>
            )}
            {catalogMessage && (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                {catalogMessage}
              </p>
            )}
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function ExperimentalBadge() {
  return (
    <span className="shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-200">
      Experimental
    </span>
  );
}
