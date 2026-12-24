import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as React from "react";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

// Runs the page our react-native-image-viewing patch ships, which Vite does not transform.
const require = NodeModule.createRequire(import.meta.url);
const page = NodePath.join(
  NodePath.dirname(require.resolve("react-native-image-viewing/package.json")),
  "dist/components/ImageItem/ImageItem.android.js",
);

type ImageSource = { uri?: string; cacheKey?: string; unavailable?: string };

function loadPage(getCachePathAsync: (key: string) => Promise<string | null>) {
  const babel = require("@babel/core") as {
    transformSync: (code: string, options: object) => { code: string };
  };
  const { code } = babel.transformSync(NodeFS.readFileSync(page, "utf8"), {
    babelrc: false,
    configFile: false,
    filename: page,
    presets: [[require.resolve("babel-preset-expo"), { enableBabelRuntime: false }]],
    caller: { name: "metro", platform: "android", isDev: false },
  });
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Picture = ({ source }: { source: ImageSource }) => <img src={source.uri} />;
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "react-native": {
      Animated: {
        Image: Picture,
        Value: class {
          interpolate = () => 1;
          setValue = () => {};
        },
        createAnimatedComponent: (component: unknown) => component,
      },
      Dimensions: { get: () => ({ width: 400, height: 800 }) },
      ScrollView: Box,
      StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
      Text: Box,
      View: Box,
    },
    "expo-image": { Image: Object.assign(Picture, { getCachePathAsync }) },
    "../../hooks/useImageDimensions": () => ({ width: 100, height: 100 }),
    "../../hooks/usePanResponder": () => [{}, 1, { x: 0, y: 0 }],
    "../../utils": { getImageStyles: () => ({}), getImageTransform: () => [{ x: 0, y: 0 }, 1] },
    "./ImageLoading": { ImageLoading: () => <p>Loading</p> },
  };
  const module = { exports: {} as { default: ComponentType<Record<string, unknown>> } };
  new Function("require", "module", "exports", code)(
    (id: string) => {
      if (id in modules) return modules[id];
      throw new Error(`Unexpected import ${id}`);
    },
    module,
    module.exports,
  );
  return module.exports.default;
}

async function open(getCachePathAsync: (key: string) => Promise<string | null>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const Page = loadPage(getCachePathAsync);
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (imageSrc: ImageSource) =>
    act(async () => root.render(<Page imageSrc={imageSrc} onZoom={() => {}} />));
  const sources = () => [...host.querySelectorAll("img")].map((image) => image.src);
  return { host, show, sources };
}

it("waits on an image with no URL or cached copy yet, then shows it", async () => {
  const { host, show, sources } = await open(async () => null);
  await show({});
  expect(host.textContent).toBe("Loading");

  await show({ uri: "https://host/a.png", cacheKey: "a" });
  expect(sources()).toEqual(["https://host/a.png"]);
});

it("says so when an image with no cached copy cannot be resolved", async () => {
  const { host, show } = await open(async () => null);
  await show({ unavailable: "Image unavailable" });
  expect(host.textContent).toBe("Image unavailable");
});

it("shows a cached copy while its URL is unknown", async () => {
  const { show, sources } = await open(async () => "/cache/a");
  await show({ cacheKey: "a" });
  expect(sources()).toEqual(["file:///cache/a"]);
});

it("shows a local file directly", async () => {
  const { show, sources } = await open(async () => null);
  await show({ uri: "file:///draft.png" });
  expect(sources()).toEqual(["file:///draft.png"]);
});
