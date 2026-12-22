import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useSettings } from "@/hooks/useSettings";

export function WorktreeIsolationSettings() {
  const { settings, settingsLoading, updateSettings, refreshSettings } =
    useSettings();
  const enabled = !!settings?.enableWorktreeIsolation;
  // The read finished without settings: the switch stays disabled (its
  // stored value is unknown), so say why and offer to read them again.
  const settingsUnavailable = !settings && !settingsLoading;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Switch
          id="enable-worktree-isolation"
          aria-label="Worktree isolation"
          checked={enabled}
          // Until settings load the switch reads `false` whatever the stored
          // value is, so a click here would send the opposite of what the
          // user sees once the query resolves.
          disabled={!settings}
          onCheckedChange={(checked) => {
            void updateSettings({ enableWorktreeIsolation: checked }).catch(
              () => {},
            );
          }}
        />
        <Label htmlFor="enable-worktree-isolation">Worktree isolation</Label>
      </div>
      {/* The status region stays mounted (out of the layout while empty) so
          screen readers announce the text when a failed read adds it. */}
      <div
        className={settingsUnavailable ? "flex items-center gap-2" : "sr-only"}
      >
        <p role="status" className="text-xs text-muted-foreground">
          {settingsUnavailable &&
            "Dyad couldn't load your settings, so this switch is unavailable."}
        </p>
        {settingsUnavailable && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshSettings().catch(() => {})}
          >
            Retry
          </Button>
        )}
      </div>
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Give each chat that edits code its own Git branch and working directory,
        including a new app&apos;s first chat. Dyad merges each chat&apos;s
        finished work back into the app&apos;s branch after checking the
        combined code. Turning this on affects the next turns you send; a
        running agent keeps its current workspace. Turning it off stops new
        isolated workspaces but keeps existing ones and their unfinished work.
      </p>
      {enabled && (
        <p className="text-xs text-muted-foreground">
          Previews of apps and chats you have switched away from still stop
          after ten minutes unless you keep them running or the chat is still
          working. After an hour of inactivity, Dyad also stops the chat&apos;s
          preview and frees disk space by removing its worktree when it is clean
          and has no unmerged changes. The Git branch stays available. Sending a
          message or starting the preview restores the worktree and may
          reinstall dependencies. A preview on screen, a running turn or a
          pending merge delays cleanup.
        </p>
      )}
    </div>
  );
}
