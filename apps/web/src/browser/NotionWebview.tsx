import { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { previewBridge } from "~/components/preview/previewBridge";
import { Button } from "~/components/ui/button";
import { useServerConfigs } from "~/state/entities";

import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { acquireDesktopTab, withDesktopTab } from "./desktopTabLifetime";
import { resolveHostedBrowserWebviewWrapperStyle } from "./hostedBrowserWebviewStyle";
import {
  isNotionLoginPage,
  isNotionSignedInPage,
  NOTION_URL,
  notionLoginHandoff,
  notionShownPage,
  notionStartPage,
} from "./notionLogin";
import { useNotionViewStore } from "./notionViewStore";
import { usePreviewWebviewConfig } from "./previewWebviewConfigState";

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
  const url = useNotionViewStore((state) => state.url);
  const page = useNotionViewStore((state) => state.page);
  const loggedOut = isNotionLoginPage(url);
  const openedPage = useRef<string | null>(null);
  const configuredPage = notionStartPage(
    [...useServerConfigs().values()].map((server) => server.settings.notionPage),
  );
  // Keeps the page when its server disconnects, so Notion does not navigate away.
  const [startPage, setStartPage] = useState(configuredPage);
  if (configuredPage !== null && configuredPage !== startPage) setStartPage(configuredPage);
  const wantedPage = page ?? startPage;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the page with the desktop, which handles its popups, links, zoom and sound
  useEffect(() => {
    const bridge = previewBridge;
    if (!webview || !bridge) return;
    const lease = acquireDesktopTab(NOTION_TAB_ID);
    const register = () =>
      withDesktopTab(NOTION_TAB_ID, () =>
        bridge.registerWebview(NOTION_TAB_ID, webview.getWebContentsId()),
      );
    const reload = () => {
      openedPage.current = null;
      useNotionViewStore.getState().navigated("");
      setGeneration((current) => current + 1);
    };
    // Clicks in the page never reach this document, so replay one to close open menus.
    const closeMenus = () =>
      webview.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
      );
    const navigated = (event: Event) => {
      const { url, isMainFrame = true } = event as Event & {
        readonly url: string;
        readonly isMainFrame?: boolean;
      };
      if (isMainFrame) useNotionViewStore.getState().navigated(url);
    };
    webview.addEventListener("did-navigate", navigated);
    webview.addEventListener("did-navigate-in-page", navigated);
    webview.addEventListener("dom-ready", register);
    webview.addEventListener("render-process-gone", reload);
    webview.addEventListener("focus", closeMenus);
    return () => {
      webview.removeEventListener("did-navigate", navigated);
      webview.removeEventListener("did-navigate-in-page", navigated);
      webview.removeEventListener("dom-ready", register);
      webview.removeEventListener("render-process-gone", reload);
      webview.removeEventListener("focus", closeMenus);
      lease.release();
    };
  }, [webview]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Notion opens the last visited page, also after a login, so move on to the wanted one once
  useEffect(() => {
    if (loggedOut) openedPage.current = null;
    if (!webview || !wantedPage || openedPage.current === wantedPage) return;
    if (!isNotionSignedInPage(url)) return;
    openedPage.current = wantedPage;
    // The view is already there, as after making the page.
    const wantedId = notionShownPage(wantedPage)?.id;
    if (wantedId !== undefined && notionShownPage(url)?.id === wantedId) return;
    void webview.loadURL(wantedPage).catch(() => undefined);
  }, [webview, wantedPage, url, loggedOut]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the desktop when the page is on screen
  useEffect(() => {
    const bridge = previewBridge;
    if (!webview || !bridge) return;
    withDesktopTab(NOTION_TAB_ID, () => bridge.setShown(NOTION_TAB_ID, active));
  }, [webview, active]);

  if (!config) return null;
  return (
    <div className="flex size-full flex-col">
      {loggedOut && webview ? <NotionBrowserLogin webview={webview} /> : null}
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
        className="flex min-h-0 w-full flex-1"
      />
    </div>
  );
}

/** Notion's own login page starts from nothing; this uses the login the person's browser has. */
function NotionBrowserLogin({ webview }: { readonly webview: HTMLElementTagNameMap["webview"] }) {
  const bridge = window.desktopBridge?.notionLogin;
  const [step, setStep] = useState<"idle" | "waiting" | "failed">("idle");
  if (!bridge) return null;

  const start = async () => {
    setStep("waiting");
    const login = await bridge.start().catch(() => ({ status: "unavailable" as const }));
    if (login.status !== "received") {
      return setStep(login.status === "cancelled" ? "idle" : "failed");
    }
    const handoff = notionLoginHandoff(login, Date.now());
    await webview.executeJavaScript(handoff.script);
    // Rejects when Notion moves on to the workspace before the callback page finished loading.
    await webview.loadURL(handoff.url).catch(() => undefined);
    setStep("idle");
  };

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-3 py-2 text-sm">
      <p className="min-w-0 text-foreground" role="status">
        {step === "waiting" ? (
          <T>Finish in your browser. It sends you back here.</T>
        ) : step === "failed" ? (
          <T>That didn't work. Enter your email below and Notion sends you a code.</T>
        ) : (
          <T>Already logged in to Notion in your browser?</T>
        )}
      </p>
      {step === "waiting" ? (
        <Button size="sm" variant="outline" onClick={() => void bridge.cancel()}>
          <T>Cancel</T>
        </Button>
      ) : (
        <Button size="sm" onClick={() => void start()}>
          <T>Use my browser's login</T>
        </Button>
      )}
    </div>
  );
}
