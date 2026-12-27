import { DesktopNotionLoginResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopNotionLogin from "../../app/DesktopNotionLogin.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const start = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.NOTION_LOGIN_START_CHANNEL,
  payload: Schema.Void,
  result: DesktopNotionLoginResult,
  handler: Effect.fn("desktop.ipc.notionLogin.start")(function* () {
    const notionLogin = yield* DesktopNotionLogin.DesktopNotionLogin;
    return yield* notionLogin.login;
  }),
});

export const cancel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.NOTION_LOGIN_CANCEL_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.notionLogin.cancel")(function* () {
    const notionLogin = yield* DesktopNotionLogin.DesktopNotionLogin;
    yield* notionLogin.cancel;
  }),
});
