import desktopStreamScript from "@t3tools/mobile-desktop-stream";
import type { AgentDesktopVideoStatus } from "@t3tools/client-runtime/agent-desktop/video-player";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { WebView } from "react-native-webview";

import {
  desktopStreamBaseUrl,
  desktopStreamDocument,
  desktopStreamMessage,
  type DesktopStreamConfiguration,
} from "./desktop-stream-document";

/**
 * Plays one connection to a desktop's video. The parent remounts it (by key) to reconnect or to
 * change quality; rotation changes in place.
 */
export function AgentDesktopVideoView(props: {
  readonly url: string;
  readonly credentials: boolean;
  readonly background: string;
  readonly rotated: boolean;
  readonly onStatus: (status: AgentDesktopVideoStatus) => void;
}) {
  const webView = useRef<WebView<object>>(null);
  const [source] = useState(() => ({
    html: desktopStreamDocument(
      JSON.stringify({
        url: props.url,
        credentials: props.credentials,
        background: props.background,
        rotated: props.rotated,
      } satisfies DesktopStreamConfiguration),
      desktopStreamScript,
    ),
    baseUrl: desktopStreamBaseUrl(Platform.OS),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- turns the picture inside the WebView without restarting its stream
  useEffect(() => {
    webView.current?.injectJavaScript(
      `window.T3DesktopStream?.setRotated(${props.rotated ? "true" : "false"}); true;`,
    );
  }, [props.rotated]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the WebView's fetch and decoder when this view unmounts
  useLayoutEffect(() => {
    const view = webView.current;
    return () => view?.injectJavaScript("window.T3DesktopStream?.stop(); true;");
  }, []);
  const fail = () => props.onStatus({ type: "failed", reason: "network" });
  const ready = useRef(false);
  return (
    <WebView<object>
      ref={webView}
      source={source}
      originWhitelist={["*"]}
      bounces={false}
      mixedContentMode="always"
      allowUniversalAccessFromFileURLs
      contentInsetAdjustmentBehavior="never"
      setSupportMultipleWindows={false}
      setBuiltInZoomControls
      setDisplayZoomControls={false}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      style={{ flex: 1, backgroundColor: props.background }}
      onError={fail}
      onHttpError={fail}
      onContentProcessDidTerminate={fail}
      onRenderProcessGone={fail}
      onShouldStartLoadWithRequest={(request) =>
        request.url === "about:blank" || request.url === source.baseUrl
      }
      onMessage={(event) => {
        // The first message means the script runs; a turn requested before then was lost.
        if (!ready.current) {
          ready.current = true;
          webView.current?.injectJavaScript(
            `window.T3DesktopStream?.setRotated(${props.rotated ? "true" : "false"}); true;`,
          );
        }
        const status = desktopStreamMessage(event.nativeEvent.data);
        if (status !== null) props.onStatus(status);
      }}
    />
  );
}
