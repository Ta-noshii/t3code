import { describe, expect, it } from "vite-plus/test";

import { classifyMarkdownImageSource, messageCarriesMedia } from "./markdownImages.js";

describe("classifyMarkdownImageSource", () => {
  it.each([
    ["images/result.png", "/workspace/project", "/workspace/project/images/result.png"],
    [
      "images\\result.png",
      "C:\\Users\\dara\\project",
      "C:\\Users\\dara\\project\\images\\result.png",
    ],
    ["file:///workspace/project/image%20one.png", null, "/workspace/project/image one.png"],
  ])("maps %s to a workspace file", (source, workspaceRoot, path) => {
    expect(classifyMarkdownImageSource(source, workspaceRoot)).toEqual({
      _tag: "WorkspaceFile",
      path,
      ...(source.startsWith("file:") ? {} : { relative: true }),
    });
  });

  it.each(["image.png", "javascript:alert(1)"])(
    "blocks unsupported or unresolved source %s",
    (source) => {
      expect(classifyMarkdownImageSource(source)).toEqual({ _tag: "Blocked" });
    },
  );

  // Loading these makes Windows send the user's NTLM credentials to the named host.
  it.each([
    "file://attacker.test/share/cat.jpg",
    "\\\\attacker.test\\share\\cat.jpg",
    "\\\\server\\other\\cat.jpg",
  ])("blocks network path %s outside the project", (source) => {
    expect(classifyMarkdownImageSource(source, "\\\\server\\share\\project")).toEqual({
      _tag: "Blocked",
    });
  });
});

describe("messageCarriesMedia", () => {
  it.each([
    ["![demo](/home/user/project/demo.mp4)", true],
    ["See ![chart](https://example.com/chart.png) above", true],
    ["[the log](/home/user/project/out.log) and some prose", false],
    ["Plain progress note.", false],
    ["```md\n![demo](demo.mp4)\n```", false],
    ["`![demo](demo.mp4)`", false],
  ])("%s -> %s", (text, expected) => {
    expect(messageCarriesMedia({ text })).toBe(expected);
  });

  it("counts attached files", () => {
    expect(messageCarriesMedia({ text: "Done.", attachments: [{}] })).toBe(true);
  });
});
