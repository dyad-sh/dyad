import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSettings } from "@/hooks/useSettings";
import { useSupabaseSignIn } from "@/hooks/useSupabaseSignIn";

/** Signs in to Supabase again, keeping existing project links. */
export function SupabaseSignInButton({ appId }: { appId?: number }) {
  const { t } = useTranslation("home");
  const { settings } = useSettings();
  const { flowState, isFlowActive, isFinishing, signIn, cancel } =
    useSupabaseSignIn({ appId, reconnect: true });
  const isBusy = isFlowActive || isFinishing;
  // The browser step is over once the token exchange starts.
  const busyLabel =
    flowState.status === "awaiting-return"
      ? "integrations.supabase.waitingForSignIn"
      : flowState.status === "starting"
        ? "integrations.supabase.completingSignIn"
        : "integrations.supabase.finishingSignIn";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        onClick={() => void signIn()}
        disabled={!settings || isBusy}
        className="w-auto min-h-10 h-auto max-w-full whitespace-normal flex items-center justify-center px-4 py-2 border-2 transition-colors font-medium text-sm dark:bg-gray-900 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800"
        data-testid="supabase-reconnect-sign-in-button"
      >
        {isBusy ? (
          <>
            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
            {t(busyLabel)}
          </>
        ) : (
          t("integrations.supabase.reconnect")
        )}
      </Button>
      {isFlowActive && "invocationRef" in flowState && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="cancel-supabase-reconnect-button"
          onClick={cancel}
        >
          {t("integrations.supabase.cancelSignIn")}
        </Button>
      )}
    </div>
  );
}
