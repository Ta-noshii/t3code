import { type AgentDesktop, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agentDesktopVideoQualityDetail,
  agentDesktopVideoQualityLabel,
  defaultAgentDesktopVideoQuality,
  threadAgentDesktops,
} from "./agentDesktops.ts";

const parent = ThreadId.make("thread-parent");
const child = ThreadId.make("thread-child");
const other = ThreadId.make("thread-other");

const desktop = (name: string, threadIds: ReadonlyArray<ThreadId>): AgentDesktop => ({
  name,
  threadId: threadIds[0] ?? null,
  threadIds,
  threadTitle: "",
  projectTitle: "",
  apps: [],
  createdAt: 0,
});

describe("threadAgentDesktops", () => {
  const state = {
    supported: true,
    desktops: [
      desktop("from-child", [child, parent]),
      desktop("from-other", [other]),
      desktop("unowned", []),
    ],
  };

  it("lists the desktops a subagent opened under its parent thread", () => {
    expect(threadAgentDesktops(state, parent).map((entry) => entry.name)).toEqual(["from-child"]);
    expect(threadAgentDesktops(state, child).map((entry) => entry.name)).toEqual(["from-child"]);
  });

  it("lists nothing before the state loads", () => {
    expect(threadAgentDesktops(null, parent)).toEqual([]);
  });
});

describe("agent desktop video quality", () => {
  it("starts relay connections at Medium and direct ones at High", () => {
    expect(defaultAgentDesktopVideoQuality("RelayConnectionTarget")).toBe("medium");
    expect(defaultAgentDesktopVideoQuality("PrimaryConnectionTarget")).toBe("high");
    expect(defaultAgentDesktopVideoQuality(null)).toBe("high");
  });

  it("describes each step in English without a resolver", () => {
    expect(agentDesktopVideoQualityLabel("low")).toBe("Data saver");
    expect(agentDesktopVideoQualityDetail("source")).toBe(
      "Full size, up to 30 fps, up to 12 Mbit/s",
    );
    expect(agentDesktopVideoQualityDetail("medium")).toBe("960 px wide, 15 fps, up to 2 Mbit/s");
  });
});
