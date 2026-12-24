import { useAtom } from "jotai";
import { dismissedSupabaseReconnectionAppIdsAtom } from "@/atoms/supabaseAtoms";
import { useSettings } from "@/hooks/useSettings";
import { useLoadApp } from "@/hooks/useLoadApp";
import { SupabaseReconnectionNotice } from "../SupabaseReconnectionNotice";

/**
 * Shown while the organization behind this app's Supabase project needs a new
 * sign-in. Keyed to the organization's `reconnectRequired` flag, which a
 * successful sign-in to that organization clears, so the banner leaves once
 * reconnection actually worked.
 */
export function SupabaseReconnectionBanner({
  appId,
}: {
  appId: number | null;
}) {
  const { settings } = useSettings();
  const { app } = useLoadApp(appId);
  const [dismissedAppIds, setDismissedAppIds] = useAtom(
    dismissedSupabaseReconnectionAppIdsAtom,
  );
  const organizationSlug = app?.supabaseOrganizationSlug;
  if (
    appId === null ||
    dismissedAppIds.has(appId) ||
    !app?.supabaseProjectId ||
    app.supabaseSelfHosted ||
    !organizationSlug ||
    !settings?.supabase?.organizations?.[organizationSlug]?.reconnectRequired
  )
    return null;
  return (
    <div className="px-4 pt-3">
      <SupabaseReconnectionNotice
        appId={appId}
        onDismiss={() =>
          setDismissedAppIds((current) => new Set(current).add(appId))
        }
      />
    </div>
  );
}
