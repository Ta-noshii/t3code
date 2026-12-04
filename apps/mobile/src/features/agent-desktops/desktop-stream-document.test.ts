import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import { desktopStreamDocument, desktopStreamMessage } from "./desktop-stream-document";

const embeddedScript = (html: string) => html.match(/<script>([\s\S]*)<\/script>/)![1]!;

describe("agent desktop stream document", () => {
  it("keeps a ticket in the URL from ending the embedded script", () => {
    const url = 'https://host/api/agent-desktops/a/video.avcc?wsTicket=</script><script>alert("x")';
    const html = desktopStreamDocument(
      JSON.stringify({ url }),
      "var T3DesktopStream={start(input){return input}};",
    );
    expect(html.match(/<script>/g)).toHaveLength(1);
    const input: unknown = NodeVM.runInNewContext(embeddedScript(html), {
      window: { addEventListener() {} },
    });
    expect(input).toEqual({ url });
  });

  it("reports a script that fails to start as a failed stream", () => {
    const postMessage = vi.fn();
    const html = desktopStreamDocument(
      "{}",
      'var T3DesktopStream={start(){throw new Error("x")}};',
    );
    NodeVM.runInNewContext(embeddedScript(html), {
      window: { addEventListener() {}, ReactNativeWebView: { postMessage } },
    });
    expect(desktopStreamMessage(postMessage.mock.calls[0]![0] as string)).toEqual({
      type: "failed",
      reason: "decoder",
    });
  });

  it("allows pinch zoom", () => {
    expect(desktopStreamDocument("{}", "")).toContain("user-scalable=yes");
  });
});

describe("agent desktop stream messages", () => {
  it.each([
    [{ type: "connecting" }],
    [{ type: "streaming", width: 1920, height: 1054 }],
    [{ type: "ended" }],
    [{ type: "failed", reason: "http", status: 503 }],
    [{ type: "failed", reason: "stalled" }],
  ])("reads the player status %j", (status) =>
    expect(desktopStreamMessage(JSON.stringify({ type: "status", status }))).toEqual(status),
  );

  it.each([
    "invalid JSON",
    "null",
    "{}",
    '{"type":"status"}',
    '{"type":"status","status":{"type":"unknown"}}',
    '{"type":"status","status":{"type":"streaming","width":"1"}}',
    '{"type":"status","status":{"type":"failed","reason":"other"}}',
    '{"type":"other","status":{"type":"ended"}}',
  ])("ignores invalid bridge messages: %s", (data) =>
    expect(desktopStreamMessage(data)).toBeNull(),
  );
});
