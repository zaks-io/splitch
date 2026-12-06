import type {
  EntityPrivacyLedgerInput,
  EntityPrivacyLedgerRecord,
} from "./config-store-app-identity-ledger";

export interface ConfigStoreAppIdentityDurableObjectStub {
  readAppIdentity(
    appId: string,
    options?: { readonly lease: true; readonly runSnapshotRetry?: boolean },
  ): Promise<string | null | { readonly value: string | null; readonly expiresAt: number }>;
  putAppIdentityIfAbsent(appId: string, value: string): Promise<string>;
  resetCompromisedAppIdentity(appId: string, resetId: string): Promise<string>;
  assertAppIdentityTrafficAllowed(appId: string): Promise<void>;
  beginEntityPrivacy(appId: string): Promise<string>;
  recordEntityDeletionSuppression(
    appId: string,
    expectedVersion: string,
    input: { idType: string; targetingKeyHashes: readonly string[]; deleteBeforeTs: string },
  ): Promise<void>;
  recordEntityPrivacyRequest(
    appId: string,
    expectedVersion: string,
    input: EntityPrivacyLedgerInput,
  ): Promise<EntityPrivacyLedgerRecord>;
}

interface ConfigStoreAppIdentityNamespace {
  getByName(name: string): ConfigStoreAppIdentityDurableObjectStub;
}

export interface ConfigStoreAppIdentityAccess {
  assertAppIdentityTrafficAllowed?(appId: string): Promise<void>;
  beginEntityPrivacy?(appId: string): Promise<string>;
  recordEntityDeletionSuppression?(
    appId: string,
    expectedVersion: string,
    input: { idType: string; targetingKeyHashes: readonly string[]; deleteBeforeTs: string },
  ): Promise<void>;
  recordEntityPrivacyRequest?(
    appId: string,
    expectedVersion: string,
    input: EntityPrivacyLedgerInput,
  ): Promise<EntityPrivacyLedgerRecord>;
}

export interface AppIdentityResetAccess {
  resetCompromisedAppIdentity(appId: string, resetId: string): Promise<string>;
}

export function durableAppIdentityResetAccess(
  namespace: ConfigStoreAppIdentityNamespace,
): AppIdentityResetAccess {
  return {
    resetCompromisedAppIdentity(appId, resetId) {
      return identityStub(namespace, appId).resetCompromisedAppIdentity(appId, resetId);
    },
  };
}

export function durableConfigStoreAppIdentityAccess(
  namespace: ConfigStoreAppIdentityNamespace,
): Required<ConfigStoreAppIdentityAccess> {
  return {
    assertAppIdentityTrafficAllowed(appId) {
      return identityStub(namespace, appId).assertAppIdentityTrafficAllowed(appId);
    },
    beginEntityPrivacy(appId) {
      return identityStub(namespace, appId).beginEntityPrivacy(appId);
    },
    recordEntityDeletionSuppression(appId, expectedVersion, input) {
      return identityStub(namespace, appId).recordEntityDeletionSuppression(
        appId,
        expectedVersion,
        input,
      );
    },
    recordEntityPrivacyRequest(appId, expectedVersion, input) {
      return identityStub(namespace, appId).recordEntityPrivacyRequest(
        appId,
        expectedVersion,
        input,
      );
    },
  };
}

function identityStub(namespace: ConfigStoreAppIdentityNamespace, appId: string) {
  return namespace.getByName(`app-identity:${appId}`);
}
