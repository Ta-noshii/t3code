import { createPinboardAtoms } from "@t3tools/client-runtime/state/pinboard";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const pinboard = createPinboardAtoms({
  runtime: connectionAtomRuntime,
  environments: environmentPresentations.presentationsAtom,
  session: environmentSession.sessionStateAtom,
  updateSettings: serverEnvironment.updateSettings,
});
