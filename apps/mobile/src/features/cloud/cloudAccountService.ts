import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  isComposerDraftPersistenceError,
  readComposerCloudDraftOwnership,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

let preparation: {
  readonly accountId: string;
  readonly step: "read-draft-owner" | "preserve-previous-account" | "restore-drafts";
  readonly storageOperation?: string;
} | null = null;

export function cloudAccountDiagnostic(): string {
  const state = cloudAccountService.getState();
  if (state._tag === "Activating" || state._tag === "Failed") {
    if (preparation?.accountId === state.accountId) {
      const { step, storageOperation } = preparation;
      return storageOperation
        ? `${state._tag}/${step}/${storageOperation}`
        : `${state._tag}/${step}`;
    }
  }
  return state._tag;
}

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
  try {
    setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  } catch (error) {
    console.warn("[cloud-account] Could not set up agent notifications", error);
  }
}

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

const cleanUpCloudAccount = async (
  clerk: ClerkInstance,
  accountId: string | null,
  wasActive: boolean,
) => {
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
  const results = await Promise.all([
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
    ...(wasActive
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(
              unregisterAgentAwarenessDeviceForCurrentUser(clerkTokenReader(clerk)),
            ),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ source, accountId, wasActive }) => cleanUpCloudAccount(source, accountId, wasActive),
  prepare: async ({ source, accountId, isCurrent }) => {
    let step: NonNullable<typeof preparation>["step"] = "read-draft-owner";
    preparation = { accountId, step };
    try {
      const { accountId: storedAccount, draftsLoaded } =
        await readComposerCloudDraftOwnership(accountId);
      if (!isCurrent() || !draftsLoaded) return;
      if (storedAccount !== null && storedAccount !== accountId) {
        step = "preserve-previous-account";
        preparation = { accountId, step };
        await cleanUpCloudAccount(source, storedAccount, false);
      }
      if (!isCurrent()) return;
      step = "restore-drafts";
      preparation = { accountId, step };
      await restoreCloudComposerDrafts(accountId);
    } catch (error) {
      if (isCurrent() && isComposerDraftPersistenceError(error)) {
        preparation = { accountId, step, storageOperation: error.operation };
      }
      throw error;
    }
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, clerkTokenReader(source));
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
