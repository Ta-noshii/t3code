import { useAtomValue } from "@effect/atom-react";
import { USER_STATUS_MAX_LENGTH } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomCommand } from "../../state/use-atom-command";
import { userStatus } from "../../state/userStatus";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function SettingsUserStatusRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const status = useAtomValue(userStatus.status);
  const canSave = useAtomValue(userStatus.canSave);
  const save = useAtomCommand(userStatus.save);
  const [draft, setDraft] = useState<{ available: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const available = draft?.available ?? status?.available ?? true;
  const message = draft?.message ?? status?.message ?? "";

  const handleSave = async () => {
    setSaving(true);
    const saved = await save({ available, message });
    setSaving(false);
    if (!AsyncResult.isSuccess(saved)) return;
    setDraft(null);
    setResult(
      saved.value.saved < saved.value.total
        ? gt("Saved on {saved} of {total} servers. The others get it when they reconnect.", {
            saved: saved.value.saved,
            total: saved.value.total,
          })
        : gt("Saved."),
    );
  };

  return (
    <SettingsScreen title={gt("Your status")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsSwitchRow
            icon="person.crop.circle"
            label={gt("Available for replies")}
            value={available}
            disabled={!canSave}
            onValueChange={(next) => {
              setResult(null);
              setDraft({ available: next, message });
            }}
          />
          <View className="gap-2 border-t border-border-subtle px-4 py-3">
            <Text className="text-sm text-foreground-muted">
              <T>Note for agents</T>
            </Text>
            <TextInput
              accessibilityLabel={gt("Note for agents")}
              value={message}
              onChangeText={(next) => {
                setResult(null);
                setDraft({ available, message: next });
              }}
              readOnly={!canSave}
              multiline
              maxLength={USER_STATUS_MAX_LENGTH}
              textAlignVertical="top"
              placeholder={gt("I'm asleep. Keep working as far as you can.")}
              placeholderTextColorClassName="accent-foreground-muted"
              className="min-h-20 font-sans text-base text-foreground"
            />
          </View>
        </SettingsSection>
        <Text className="px-1 text-sm text-foreground-muted">
          {canSave ? (
            <T>
              Agents see this note on every turn and when they ask you something. It syncs to all
              your connected servers.
            </T>
          ) : (
            <T>Connect to a server that supports status to set it.</T>
          )}
        </Text>
        {result ? <Text className="px-1 text-sm text-foreground">{result}</Text> : null}
        <Button
          label={gt("Save")}
          loading={saving}
          disabled={!canSave || saving || draft === null}
          onPress={() => void handleSave()}
        />
      </ScrollView>
    </SettingsScreen>
  );
}
