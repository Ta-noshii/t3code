import { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { previewBridge } from "~/components/preview/previewBridge";

import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { acquireDesktopTab, withDesktopTab } from "./desktopTabLifetime";
import { resolveHostedBrowserWebviewWrapperStyle } from "./hostedBrowserWebviewStyle";
import { usePreviewWebviewConfig } from "./previewWebviewConfigState";

export const NOTION_URL = "https://app.notion.com/";
/** Notion's page belongs to no thread, so it has a tab id of its own. */
export const NOTION_TAB_ID = "notion";
// Scopes the saved login to this page, whichever servers the app is connected to.
const NOTION_LOGIN_SCOPE = EnvironmentId.make("notion");

/** Loads when the Notion page first opens, then stays loaded so coming back is instant. */
export function NotionWebview() {
  const [opened, setOpened] = useState(false);
  const { rect, visible, zIndex } = useBrowserSurfaceStore(
    useShallow((state) => {
      const surface = state.byTabId[NOTION_TAB_ID];
      return {
        rect: surface?.rect ?? null,
        visible: surface?.visible ?? false,
        zIndex: surface?.zIndex ?? 30,
      };
    }),
  );
  const active = visible && rect !== null;
  if (active && !opened) setOpened(true);
  if (!opened) return null;
  return (
    <div
      className="fixed overflow-hidden bg-background"
      style={resolveHostedBrowserWebviewWrapperStyle({
        active,
        renderingActive: active,
        zIndex,
        rect,
        hiddenSize: { width: rect?.width ?? 1280, height: rect?.height ?? 800 },
      })}
    >
      <NotionGuest active={active} />
    </div>
  );
}

function NotionGuest({ active }: { readonly active: boolean }) {
  const config = usePreviewWebviewConfig(NOTION_LOGIN_SCOPE);
  const [generation, setGeneration] = useState(0);
  const [webview, setWebview] = useState<HTMLElementTagNameMap["webview"] | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the page with the desktop, which handles its popups, links, zoom and sound
  useEffect(() => {
    const bridge = previewBridge;
    if (!webview || !bridge) return;
    const lease = acquireDesktopTab(NOTION_TAB_ID);
    const register = () =>
      withDesktopTab(NOTION_TAB_ID, () =>
        bridge.registerWebview(NOTION_TAB_ID, webview.getWebContentsId()),
      );
    const reload = () => setGeneration((current) => current + 1);
    // Clicks in the page never reach this document, so replay one to close open menus.
    const closeMenus = () =>
      webview.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
      );
    webview.addEventListener("dom-ready", register);
    webview.addEventListener("render-process-gone", reload);
    webview.addEventListener("focus", closeMenus);
    return () => {
      webview.removeEventListener("dom-ready", register);
      webview.removeEventListener("render-process-gone", reload);
      webview.removeEventListener("focus", closeMenus);
      lease.release();
    };
  }, [webview]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the desktop when the page is on screen
  useEffect(() => {
    const bridge = previewBridge;
    if (!webview || !bridge) return;
    withDesktopTab(NOTION_TAB_ID, () => bridge.setShown(NOTION_TAB_ID, active));
  }, [webview, active]);

  if (!config) return null;
  return (
    <webview
      key={generation}
      ref={(node: HTMLElement | null) =>
        setWebview(node as HTMLElementTagNameMap["webview"] | null)
      }
      // Electron needs allowpopups at attachment. React drops boolean values for unknown attributes.
      {...({ allowpopups: "true" } as unknown as { readonly allowpopups?: boolean })}
      src={NOTION_URL}
      partition={config.partition}
      webpreferences={config.webPreferences}
      {...(config.preloadUrl ? { preload: config.preloadUrl } : {})}
      aria-hidden={active ? undefined : true}
      className="flex size-full"
    />
  );
}
