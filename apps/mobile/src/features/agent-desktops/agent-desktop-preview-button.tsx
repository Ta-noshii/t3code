import type { EnvironmentId } from "@t3tools/contracts";
import { plural, part, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { AgentDesktopThumbnail } from "./AgentDesktopThumbnail";

/** A live thumbnail of the first desktop the thread's agents have open. */
export function AgentDesktopPreviewButton(props: {
  readonly environmentId: EnvironmentId;
  readonly names: ReadonlyArray<string>;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const count = props.names.length;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${plural(
        { count },
        {
          "=1": "Watch agent desktop",
          other: part`Watch ${{ count }} agent desktops`,
        },
      )}`}
      accessibilityHint={gt`Shows the desktops this thread's agents opened`}
      onPress={props.onPress}
      className="h-11 shrink-0 items-center justify-center px-1.5 active:opacity-70"
    >
      <AgentDesktopThumbnail
        environmentId={props.environmentId}
        name={props.names[0]!}
        className="h-7 w-12 rounded-md"
      />
      {count > 1 ? (
        <View className="absolute right-0.5 top-1 min-w-4 items-center rounded-full bg-primary px-1">
          <AppText className="text-2xs font-t3-bold text-primary-foreground">{count}</AppText>
        </View>
      ) : null}
    </Pressable>
  );
}
