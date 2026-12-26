import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import Animated, { useAnimatedStyle, type DerivedValue } from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { QuestionText } from "./PendingUserInputCard";

const NO_REQUESTS_ATOM = Atom.make<PendingThreadRequests | null>(null);

/**
 * A message the agent wants confirmed, above the composer until the user says they read it. One at
 * a time, oldest first, so none is confirmed without its text on screen.
 */
export function ReadCheckCard(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly workspaceRoot: string | null;
  readonly maxHeight: DerivedValue<number>;
}) {
  const { threadRef, maxHeight } = props;
  const readChecks =
    useAtomValue(
      threadRef === null
        ? NO_REQUESTS_ATOM
        : environmentThreadDetails.pendingRequestsAtom(threadRef),
    )?.readChecks ?? [];
  const readCheck = readChecks[0];
  if (threadRef === null || readCheck === undefined) return null;
  return (
    <ReadCheck
      key={readCheck.requestId}
      threadRef={threadRef}
      workspaceRoot={props.workspaceRoot}
      maxHeight={maxHeight}
      readCheck={readCheck}
      more={readChecks.length - 1}
    />
  );
}

function ReadCheck(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly maxHeight: DerivedValue<number>;
  readonly readCheck: PendingThreadRequests["readChecks"][number];
  readonly more: number;
}) {
  const gt = useGT();
  const { threadRef, readCheck, more, maxHeight } = props;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, "confirm message");
  const [sending, setSending] = useState<RuntimeRequestId | null>(null);
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: Math.min(320, maxHeight.value / 2) }));
  const confirm = async () => {
    if (sending !== null || !canOperate) return;
    setSending(readCheck.requestId);
    await respond({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        requestId: readCheck.requestId,
        answers: readCheck.answers,
      },
    });
    setSending(null);
  };
  return (
    <Animated.View style={heightStyle} className="gap-2 px-4 pt-2 pb-3">
      <View className="flex-row items-center gap-2">
        <SymbolView
          name="envelope.badge"
          size={16}
          tintColorClassName="accent-adaptive-indigo-600-300"
        />
        <Text className="min-w-0 flex-1 font-t3-bold text-sm text-foreground" numberOfLines={2}>
          {readCheck.title}
        </Text>
        {more > 0 ? (
          <Text className="text-xs text-foreground-muted">
            {gt`${{ count: more }} more to read`}
          </Text>
        ) : null}
      </View>
      <ScrollView
        className="min-h-0"
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        style={{ flexShrink: 1 }}
      >
        <QuestionText
          markdown={readCheck.text}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          workspaceRoot={props.workspaceRoot}
          setDirection={undefined}
          preserveSoftBreaks
        />
      </ScrollView>
      <Button
        label={gt`I've read it`}
        size="compact"
        disabled={!canOperate || sending !== null}
        onPress={() => void confirm()}
      />
    </Animated.View>
  );
}
