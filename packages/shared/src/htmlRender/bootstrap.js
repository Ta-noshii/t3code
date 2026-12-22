import {
  MESSAGE_METHOD,
  STATE_METHOD,
  HTML_RENDER_MAX_MESSAGE_LENGTH,
  HTML_RENDER_MAX_STATE_LENGTH,
} from "./protocol.ts";
import { listenForImages } from "./openImage.js";
import { containedScrollIntoView } from "./scrollIntoView.js";
import { listenForShortcuts } from "./shortcuts.js";
import {
  CONTAIN_SCROLL_FRAGMENT_KEY,
  HOST_CONTEXT_CHANGED_METHOD,
  OPEN_LINK_METHOD,
  SIZE_CHANGED_METHOD,
  THEME_FRAGMENT_KEY,
} from "./protocol.ts";

function applyTheme(sheet, theme) {
  if (!theme?.variables || typeof theme.variables !== "object") return;
  const scheme = theme.appearance === "light" ? "light" : "dark";
  let css = `:root{color-scheme:${scheme};`;
  for (const [name, value] of Object.entries(theme.variables)) {
    if (/^--[a-z0-9-]+$/.test(name))
      css += name + ":" + String(value).replace(/[;{}<>]/g, "") + ";";
  }
  sheet.textContent = css + "}";
}

function installTheme(sheet) {
  // Apply the theme before first paint and strip the fragment before page routing starts.
  const match = new RegExp(`[#&]${THEME_FRAGMENT_KEY}=([^&]*)`).exec(location.hash);
  if (match) {
    try {
      applyTheme(sheet, JSON.parse(decodeURIComponent(match[1])));
      history.replaceState(history.state, "", location.pathname + location.search);
    } catch {
      // A malformed fragment or a sandbox that blocks replaceState must not disable the bridge.
    }
  }
  window.addEventListener("message", ({ data }) => {
    if (
      data?.jsonrpc === "2.0" &&
      data.method === HOST_CONTEXT_CHANGED_METHOD &&
      data.params?.styles
    ) {
      applyTheme(sheet, { appearance: data.params.theme, variables: data.params.styles.variables });
    }
  });
}

function listenForLinks() {
  let nextId = 0;
  document.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted) return;
      const link = event.composedPath().find((node) => node.matches?.("a[href]"));
      if (!link) return;
      let url;
      try {
        url = new URL(link.getAttribute("href"), document.baseURI);
      } catch {
        return;
      }
      if (!/^https?:$/.test(url.protocol) || url.href.split("#")[0] === location.href.split("#")[0])
        return;
      if (window.parent === window) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener");
        return;
      }
      event.preventDefault();
      window.parent.postMessage(
        {
          jsonrpc: "2.0",
          id: "t3-link-" + ++nextId,
          method: OPEN_LINK_METHOD,
          params: { url: url.href, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
        },
        "*",
      );
    },
    true,
  );
}

function reportHeight() {
  let lastHeight;
  function measure() {
    const root = document.documentElement;
    const boxHeight = root.getBoundingClientRect().height;
    // scrollHeight is rounded, so alone it can leave the frame a fraction short. Chromium then
    // gives trackpad swipes to the frame instead of the thread.
    const height = Math.ceil(
      root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, boxHeight) : boxHeight,
    );
    if (height === lastHeight) return;
    lastHeight = height;
    window.parent.postMessage(
      { jsonrpc: "2.0", method: SIZE_CHANGED_METHOD, params: { height } },
      "*",
    );
  }

  const observer = window.ResizeObserver && new ResizeObserver(measure);
  observer?.observe(document.documentElement);
  document.addEventListener("DOMContentLoaded", () => {
    if (document.body) observer?.observe(document.body);
    measure();
  });
  window.addEventListener("load", measure);
}

const sheet = document.getElementById("t3-theme");
if (sheet) {
  const containScroll = new RegExp(`[#&]${CONTAIN_SCROLL_FRAGMENT_KEY}(?:&|$)`).test(location.hash);
  installTheme(sheet);
  listenForLinks();
  var q = {},
    w = 0;
  window.addEventListener("message", function (e) {
    var d = e.data,
      r;
    if (
      e.source !== window.parent ||
      !d ||
      d.jsonrpc !== "2.0" ||
      typeof d.id !== "string" ||
      !(r = q[d.id])
    )
      return;
    delete q[d.id];
    if (d.error) r[1](new Error(String(d.error.message || "The message was not sent.")));
    else r[0](d.result);
  });
  function R(m, y, f, x) {
    if (window.parent !== window) {
      q[m.id] = [y, f];
      window.parent.postMessage(m, "*");
    } else if (window.ReactNativeWebView) {
      q[m.id] = [y, f];
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
      window.ReactNativeWebView.postMessage(JSON.stringify(m));
    } else f(new Error(x));
  }
  function S(p) {
    return new Promise(function (y, f) {
      R(
        { jsonrpc: "2.0", id: "t3-state-" + ++w, method: STATE_METHOD, params: p },
        function (r) {
          y(r && typeof r.value === "string" ? r.value : null);
        },
        f,
        "Saving isn't available here.",
      );
    });
  }
  window.t3 = {
    sendMessage: function (t) {
      return new Promise(function (y, f) {
        t = t == null ? "" : String(t);
        if (!t.trim()) return f(new Error("The message is empty."));
        if (t.length > HTML_RENDER_MAX_MESSAGE_LENGTH)
          return f(new Error("The message is too long."));
        R(
          {
            jsonrpc: "2.0",
            id: "t3-message-" + ++w,
            method: MESSAGE_METHOD,
            params: { role: "user", content: [{ type: "text", text: t }] },
          },
          function () {
            y();
          },
          f,
          "Messages can't be sent from here.",
        );
      });
    },
    loadState: function () {
      return S({ op: "get" }).then(function (v) {
        if (v === null) return null;
        try {
          return JSON.parse(v);
        } catch {
          return null;
        }
      });
    },
    saveState: function (v) {
      var t;
      try {
        t = JSON.stringify(v);
      } catch {
        return Promise.reject(new Error("The state can't be saved as JSON."));
      }
      if (t === undefined) t = null;
      if (t !== null && t.length > HTML_RENDER_MAX_STATE_LENGTH)
        return Promise.reject(new Error("The state is too large to save."));
      return S({ op: "set", value: t }).then(function () {});
    },
    clearState: function () {
      return S({ op: "set", value: null }).then(function () {});
    },
  };
  document.addEventListener(
    "click",
    (event) => {
      const control = event
        .composedPath()[0]
        ?.closest?.("label,a[href],button,input,select,textarea");
      if (
        event.isTrusted &&
        control?.tagName === "LABEL" &&
        control.control &&
        document.activeElement !== control.control
      ) {
        control.control.focus({ preventScroll: true });
      }
    },
    true,
  );
  if (window.parent !== window) {
    if (containScroll) Element.prototype.scrollIntoView = containedScrollIntoView;
    reportHeight();
    listenForImages((message) => window.parent.postMessage(message, "*"));
    listenForShortcuts();
  }
}
