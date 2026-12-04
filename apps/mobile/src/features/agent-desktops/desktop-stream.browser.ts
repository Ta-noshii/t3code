import { playAgentDesktopVideo } from "@t3tools/client-runtime/agent-desktop/video-player";

import type { DesktopStreamConfiguration } from "./desktop-stream-document";

declare global {
  interface Window {
    ReactNativeWebView: { postMessage: (message: string) => void };
  }
}

let player: ReturnType<typeof playAgentDesktopVideo> | null = null;
let canvas: HTMLCanvasElement | null = null;

export function stop() {
  player?.stop();
  player = null;
}

/** Turns the picture a quarter turn so a phone held sideways shows the desktop upright. */
export function setRotated(rotated: boolean) {
  if (!canvas) return;
  Object.assign(canvas.style, {
    width: rotated ? "100vh" : "100vw",
    height: rotated ? "100vw" : "100vh",
    transform: `translate(-50%, -50%) rotate(${rotated ? 90 : 0}deg)`,
  });
}

export function start(configuration: DesktopStreamConfiguration) {
  stop();
  Object.assign(document.documentElement.style, { height: "100%", overflow: "hidden" });
  Object.assign(document.body.style, {
    margin: "0",
    height: "100%",
    overflow: "hidden",
    background: configuration.background,
  });
  canvas?.remove();
  canvas = document.createElement("canvas");
  Object.assign(canvas.style, {
    position: "fixed",
    left: "50%",
    top: "50%",
    objectFit: "contain",
  });
  setRotated(configuration.rotated);
  document.body.append(canvas);
  player = playAgentDesktopVideo({
    url: configuration.url,
    canvas,
    credentials: configuration.credentials ? "include" : "omit",
    onStatus: (status) =>
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge takes one string.
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "status", status })),
  });
}
