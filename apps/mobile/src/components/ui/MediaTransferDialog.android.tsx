import {
  AlertDialog,
  Button,
  Column,
  Icon,
  LinearProgressIndicator,
  OutlinedButton,
  Text,
} from "@expo/ui/jetpack-compose";
import { fillMaxWidth } from "@expo/ui/jetpack-compose/modifiers";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import {
  cancelMediaTransfer,
  closeMediaTransfer,
  formatTransferSize,
  getMediaTransfer,
  retryMediaTransfer,
  subscribeMediaTransfer,
  type MediaTransferSnapshot,
} from "../../lib/mediaTransfer";
import { NativeThemeHost } from "./NativeThemeHost.android";

/** The app-wide save and download dialog. Mounted once next to Dialog.Host. */
export function Host() {
  const transfer = useSyncExternalStore(subscribeMediaTransfer, getMediaTransfer, getMediaTransfer);
  if (transfer === null || transfer.hidden) return null;
  return <TransferDialog key={transfer.id} transfer={transfer} />;
}

function TransferDialog({ transfer }: { readonly transfer: MediaTransferSnapshot }) {
  const gt = useGT();
  const { themeVariables: colors } = useAppearancePreferences();
  const titleTypography = useScaledTextRole("title");
  const bodyTypography = useScaledTextRole("footnote");
  const nameTypography = useScaledTextRole("body");
  const { view } = transfer;

  const title =
    view.phase === "done"
      ? gt`Saved to Gallery`
      : view.phase === "failed"
        ? transfer.kind === "save-video"
          ? gt`Could not save video`
          : transfer.kind === "save-image"
            ? gt`Could not save image`
            : gt`Could not download file`
        : transfer.kind === "save-video"
          ? gt`Saving video`
          : transfer.kind === "save-image"
            ? gt`Saving image`
            : gt`Downloading`;

  let detail: string;
  let fraction: number | undefined;
  if (view.phase === "running") {
    const received = formatTransferSize(view.received);
    if (view.total !== null) {
      fraction = Math.min(1, view.received / view.total);
      const total = formatTransferSize(view.total);
      const percent = Math.floor(fraction * 100);
      detail = gt`${{ received }} of ${{ total }} · ${{ percent }}%`;
    } else {
      detail = view.received > 0 ? gt`${{ received }} so far` : gt`Starting…`;
    }
  } else if (view.phase === "done") {
    const location = view.location ?? "";
    detail = gt`In ${{ location }}`;
  } else {
    detail = view.message;
  }

  const primary = {
    containerColor: colors["--color-prominent-action"],
    contentColor: colors["--color-prominent-action-foreground"],
  };
  const secondary = { containerColor: "#00000000", contentColor: colors["--color-foreground"] };
  const close = () => closeMediaTransfer(transfer.id);

  return (
    <NativeThemeHost ignoreSafeAreaKeyboardInsets style={{ height: 0, width: 0 }}>
      <AlertDialog
        onDismissRequest={close}
        tonalElevation={0}
        colors={{
          containerColor: colors["--color-card"],
          titleContentColor: colors["--color-foreground"],
          textContentColor: colors["--color-foreground-secondary"],
        }}
      >
        <AlertDialog.Title>
          <Column verticalArrangement={{ spacedBy: 16 }}>
            {view.phase === "done" ? (
              <Icon
                source={require("../../../assets/icons/check-circle.xml")}
                tint={colors["--color-primary"]}
                size={24}
              />
            ) : null}
            <Text style={titleTypography}>{title}</Text>
          </Column>
        </AlertDialog.Title>
        <AlertDialog.Text>
          <Column verticalArrangement={{ spacedBy: 12 }}>
            <Text
              style={nameTypography}
              color={colors["--color-foreground"]}
              maxLines={2}
              overflow="ellipsis"
            >
              {transfer.name}
            </Text>
            {view.phase === "running" ? (
              <LinearProgressIndicator
                progress={fraction}
                color={colors["--color-primary"]}
                trackColor={colors["--color-subtle"]}
                modifiers={[fillMaxWidth()]}
              />
            ) : null}
            <Text style={bodyTypography}>{detail}</Text>
          </Column>
        </AlertDialog.Text>
        {view.phase === "running" || view.phase === "failed" ? (
          <AlertDialog.DismissButton>
            <OutlinedButton
              colors={secondary}
              onClick={() =>
                view.phase === "running" ? cancelMediaTransfer(transfer.id) : close()
              }
            >
              <Text style={bodyTypography}>
                {view.phase === "running" ? gt`Cancel` : gt`Close`}
              </Text>
            </OutlinedButton>
          </AlertDialog.DismissButton>
        ) : null}
        <AlertDialog.ConfirmButton>
          <Button
            colors={primary}
            onClick={() => (view.phase === "failed" ? retryMediaTransfer(transfer.id) : close())}
          >
            <Text style={bodyTypography}>
              {view.phase === "running"
                ? gt({ context: "button, keeps a download running in the background" })`Hide`
                : view.phase === "failed"
                  ? gt`Retry`
                  : gt`Done`}
            </Text>
          </Button>
        </AlertDialog.ConfirmButton>
      </AlertDialog>
    </NativeThemeHost>
  );
}
