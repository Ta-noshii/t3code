import { createUserStatusAtoms } from "@t3tools/client-runtime/state/user-status";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const userStatus = createUserStatusAtoms({
  runtime: connectionAtomRuntime,
  environments: environmentPresentations.presentationsAtom,
  session: environmentSession.sessionStateAtom,
  updateSettings: serverEnvironment.updateSettings,
});
