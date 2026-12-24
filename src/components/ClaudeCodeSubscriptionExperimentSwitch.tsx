import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useSettings } from "@/hooks/useSettings";
import { SETTING_IDS } from "@/lib/settingsSearchIndex";

export function ClaudeCodeSubscriptionExperimentSwitch() {
  const { settings, updateSettings } = useSettings();
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Switch
          id="enable-claude-code-subscription"
          aria-label="Enable Claude Code"
          checked={!!settings?.enableClaudeCodeSubscription}
          onCheckedChange={(checked) => {
            void updateSettings({ enableClaudeCodeSubscription: checked });
          }}
        />
        <Label htmlFor="enable-claude-code-subscription">
          Enable Claude Code
        </Label>
      </div>
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Use the official local Claude Code CLI with the account it is signed in
        with: a Claude subscription, or an API account billed per token. Agent
        mode with Dyad Pro also uses Dyad credits, like ChatGPT subscription.
        Build, Ask and Plan do not use Dyad credits. Disabling this experiment
        prevents new Claude Code turns; existing chats stay unchanged.
      </p>
      <div
        id={SETTING_IDS.enableClaudeCodeNativeTools}
        className="ml-6 space-y-1.5 border-l pl-3"
      >
        <div className="flex items-center gap-2">
          <Switch
            id="enable-claude-code-native-tools"
            aria-label="Use native Claude Code tools"
            checked={
              !!settings?.enableClaudeCodeSubscription &&
              !!settings.enableClaudeCodeNativeTools
            }
            disabled={!settings?.enableClaudeCodeSubscription}
            onCheckedChange={(checked) => {
              // A failed save already shows an error toast.
              updateSettings({ enableClaudeCodeNativeTools: checked }).catch(
                () => {},
              );
            }}
          />
          <Label htmlFor="enable-claude-code-native-tools">
            Use native Claude Code tools
          </Label>
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          In Agent mode, Claude Code works with its own tools, including shell
          access, and your own Claude Code skills and plugins. Commands run on
          your computer. Dyad&apos;s approvals and safeguards still apply.
        </p>
      </div>
    </div>
  );
}
