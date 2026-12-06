// #173 settings.access: trusted identity context reader over the host's
// verified auth contract. Extracted from App.tsx so its safe-state
// classification (denial vs dependency failure vs unexpected) is directly
// unit-testable.
//
// The principal key is a non-credential identity key; the session generation
// is reported as recorded/not-recorded, never its value. Display fields
// travel only to be labeled not-identity-evidence on the screen. A trusted
// capability source is not wired yet (#168): capabilities stay honestly
// unknown on the screen, not here. This reader never falls back to
// unverified data.

import {
  AuthenticationRequiredError,
  AuthenticationUnavailableError,
  type AccessContextReadOutcome,
  type KubernautAuthProvider,
} from "@kubernaut/ui-core";

export type AccessContextReader = () => Promise<AccessContextReadOutcome>;

export function createAccessContextReader(provider: Pick<KubernautAuthProvider, "getUser">): AccessContextReader {
  return async () => {
    try {
      const user = await provider.getUser();
      return {
        status: "ready",
        data: {
          principalKey: user.principalKey,
          authSessionRecorded: user.authSession !== undefined,
          displayName: user.name,
          email: user.email,
        },
      };
    } catch (error) {
      if (error instanceof AuthenticationRequiredError) {
        return { status: "forbidden", message: "Authentication is required for the access context." };
      }
      if (error instanceof AuthenticationUnavailableError) {
        return { status: "unavailable", message: "The identity source is temporarily unavailable." };
      }
      return { status: "unavailable", message: "The access context could not be read." };
    }
  };
}
