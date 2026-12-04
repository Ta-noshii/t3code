import type { AgentDesktopVideoStatus } from "@t3tools/client-runtime/agent-desktop/video-player";
import type { PlatformOSType } from "react-native";

export interface DesktopStreamConfiguration {
  readonly url: string;
  readonly credentials: boolean;
  readonly background: string;
  readonly rotated: boolean;
}

/** WebCodecs needs a secure context, which Android WebView only grants a synthetic https page. */
export function desktopStreamBaseUrl(viewerPlatform: PlatformOSType) {
  return viewerPlatform === "android" ? "https://localhost/" : "file:///";
}

export function desktopStreamDocument(configuration: string, script: string) {
  const safeConfiguration = configuration.replace(/</g, "\\u003c");
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  const failure = `window.ReactNativeWebView.postMessage(JSON.stringify({type:"status",status:{type:"failed",reason:"decoder"}}));`;
  // Pinch zoom is the page's own zoom, so the viewport allows it.
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,minimum-scale=1,maximum-scale=5,user-scalable=yes"></head><body><script>window.addEventListener("unhandledrejection",function(){${failure}});\n${safeScript}\ntry{T3DesktopStream.start(${safeConfiguration});}catch{${failure}}</script></body></html>`;
}

const FAILURE_REASONS = new Set(["http", "network", "stalled", "decoder", "unsupported"]);

function videoStatus(value: unknown): AgentDesktopVideoStatus | null {
  if (typeof value !== "object" || value === null || !("type" in value)) return null;
  switch (value.type) {
    case "connecting":
    case "ended":
      return { type: value.type };
    case "streaming":
      return "width" in value &&
        "height" in value &&
        typeof value.width === "number" &&
        typeof value.height === "number"
        ? { type: "streaming", width: value.width, height: value.height }
        : null;
    case "failed": {
      if (!("reason" in value) || typeof value.reason !== "string") return null;
      if (!FAILURE_REASONS.has(value.reason)) return null;
      const reason = value.reason as Extract<AgentDesktopVideoStatus, { type: "failed" }>["reason"];
      return "status" in value && typeof value.status === "number"
        ? { type: "failed", reason, status: value.status }
        : { type: "failed", reason };
    }
    default:
      return null;
  }
}

/** The player status the WebView posted, or null for anything else. */
export function desktopStreamMessage(data: string): AgentDesktopVideoStatus | null {
  try {
    const message: unknown = JSON.parse(data);
    if (typeof message !== "object" || message === null) return null;
    if (!("type" in message) || message.type !== "status" || !("status" in message)) return null;
    return videoStatus(message.status);
  } catch {
    return null;
  }
}
