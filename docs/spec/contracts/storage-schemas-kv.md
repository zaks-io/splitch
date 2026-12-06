# Storage schemas: KV namespaces and the Assignment Store

KV value schemas (Zod-parsed on every read) plus the Assignment Store's per-Entity KV read model.

Storage shapes carry internals (timestamps, dedup keys, immutability markers) that wire shapes
must not expose. Every Zod-parsed surface is listed here. (ADR-0025 "reuse at the leaf, not the envelope".)

---

## KV namespaces (Zod-parsed on every read)

Config, SDK credential, and Assignment Store payloads use a Zod-parsed `schemaVersion` envelope whose version is
**pinned to the current version** (`z.literal`, see `CURRENT_KV_SCHEMA_VERSION`). A malformed blob
or an unknown/future schema version fails loud. Evaluation recovers Flag Configuration through the
authoritative Config Store DO; control-plane readers rebuild KV from D1 (see
[../platform/contracts-and-validation.md](../platform/contracts-and-validation.md)).
(ADR-0025 "every KV read is Zod-parsed, including hot-path reads".)

| Namespace key pattern                                            | Value schema                              | TTL                          | Notes                                                                                                                 |
| ---------------------------------------------------------------- | ----------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `config:snapshot:{appId}:{environmentId}:{environmentVersion}`   | `ConfigSnapshot`                          | latest: none; superseded: 1h | Immutable Environment snapshot for Evaluation                                                                         |
| `app:{appId}:{environmentId}:flag:{flagKey}`                     | `FlagConfigKV`                            | none (invalidated on change) | Per-Flag compatibility projection; Flag Configuration is per Environment (ADR-0027)                                   |
| `app:{appId}:{environmentId}:control-plane-flag-config:{flagId}` | control-plane Flag Configuration snapshot | present: none; deleted: 62s  | Revisioned control-plane read snapshot; carries explicit present/deleted state                                        |
| `app:{appId}:{environmentId}:run:{runId}`                        | `RunConfigKV`                             | none                         | Hot-path live Experiment Run config, read only from `ExperimentConfigKV.liveRunId`                                    |
| `app:{appId}:{environmentId}:experiment:{experimentId}`          | `ExperimentConfigKV`                      | none (invalidated on change) | Edge Experiment config read; carries nullable `liveRunId` for evaluation and ingest                                   |
| `app:{appId}:event-definition:{eventName}`                       | `EventDefinitionHotConfig`                | none                         | App-level current published definition and version; `eventDefinitionConfigKey`                                        |
| `app:{appId}:{environmentId}:activation-config`                  | `ActivationConfigKV`                      | none                         | `{ bindings: { eventDefinitionId, experimentId, runId, idType }[] }`; `activationConfigKey`                           |
| `live_run:{appId}:{environmentId}:{experimentId}`                | `LiveRunKV`                               | none                         | Explicit live Run pointer written on Start and cleared on End; never inferred from latest D1                          |
| `ck:{keyMaterialHash}` / `ak:{keyHash}`                          | `CredentialCacheKV`                       | active: none; revoked: 5m    | Mutable credential entry; prefixes distinguish Client Keys from API Keys                                              |
| `revoked:{credentialCacheKey}`                                   | presence marker                           | none                         | Terminal revocation marker; checked before the mutable credential entry                                               |
| `member-profile:{userId}`                                        | `{ email }`                               | none                         | SESSION_STORE identity cache for Org member email; written at login, never in D1                                      |
| `pat:{sha256Hex(secret)}`                                        | `PersonalAccessTokenCache`                | token expiry, or none        | SESSION_STORE; `personalAccessTokenCacheKey`; strict `{ version: 1, tokenId, userId, createdAt, expiresAt, revoked }` |
| `revoked:{sub}`                                                  | revocation time, Unix seconds             | 1h                           | SESSION_STORE token revocation; rejects the subject's tokens with `iat` at or before it                               |

Presence markers, Unix-second revocation values, and the strict `{ email }` member-profile cache
do not use `kvEnvelope`. The PAT cache pins its own `version: 1`; D1 is re-read for delegated
authority. Its expiration is floored at 60 seconds after the write when expiry is closer or past.
The control-plane Flag Configuration snapshot uses its own flat envelope.

App identity is not a KV read model. The App-scoped Config Store Durable Object stores the
AES-GCM-wrapped `app:{appId}:entity-identity` atom in strongly consistent DO storage and owns
provision, lifecycle checkpoints, reset, and every hosted data-plane read (ADR-0044). A hosted read
may carry the bounded traffic lease defined by ADR-0057. The authority waits for every issued lease
before a destructive reset, so the lease does not weaken the reset fence or create a KV replica.

Only a Temporary Environment's Config Store writer stores a durable projection journal in its own
DO storage. The writer derives the immutable kind from the stored Environment row inside its
mutation queue before the first publication, including the create-time Sync copy. Permanent
Environments write no journal entries and incur no per-publication journal storage operation.
Each `projection-key:{kvKey}` entry has value `true` and is committed before that KV key is published,
including snapshot repairs, deletion tombstones, and Activation configuration writes.
Ordinary deletion retains entries. Temporary Environment teardown enumerates this journal rather
than D1 rows, deletes every listed projection, and clears journal and revision state only after all
deletes succeed. A crash or deletion failure leaves both the journal and Environment row for retry.

### FlagConfigKV

Per-Environment resolved Flag CONFIGURATION (ADR-0027): the App-level Variant catalog narrowed by
`availableVariantNames` plus the Environment's enabled state, default, and targeting.

```
{
  id:                    string
  key:                   string
  environmentId:         string
  experimentId:          string | null   // the Experiment controlling this Flag in this Environment,
                                          // or null when no Experiment controls it. Denormalized here so
                                          // the evaluate path resolves flag -> experiment in the ONE
                                          // getFlag read it already makes — never a second KV lookup
                                          // that could disagree with the flag read (ADR-0034 seam note).
  enabled:               boolean
  defaultVariantId:      string
  variants:              Variant[]
  availableVariantNames: string[]
  targetingRules:        ResolvedTargetingRule[]
  rollout:               PercentageRollout | null  // baseline rollout for traffic matching NO
                                          // Targeting Rule; null = none. NULLABLE-NOT-ABSENT, like
                                          // experimentId, so the writer must commit to a rollout or
                                          // to null and never leave the baseline ambiguous.
  updatedAt:             string  // ISO 8601; cache-bust signal
}
```

`rollout` is the config-level **baseline**: it decides only traffic that matches no Targeting Rule. A
matched rule wins outright and honours its own `percentageRollout`. Its `salt` is minted server-side
once, on the first write that sets a non-null `rollout`, and is then carried verbatim through every
rewrite of this blob — including every percentage change — so bucket membership stays stable (see
`PercentageRollout` in `leaf-schemas-flag.md`).

`experimentId` is written by the control plane whenever an Experiment begins or stops controlling this
Flag in this Environment (the same write that invalidates this key). It is read atomically with the rest
of `FlagConfigKV`, so the flag and its controlling-Experiment pointer can never be read out of sync. A
null `experimentId` flows straight to the evaluate path's "no live Run" branch — no separate lookup, no
new entity, just a nullable field on config the path already reads.

### Control-plane Flag Configuration snapshot

The control-plane read snapshot is a flat revisioned object, not a `kvEnvelope` value. Every read
validates `schemaVersion` and the embedded App, Environment, and Flag identity. Its state is one of:

```
{
  schemaVersion: number
  appId:          string
  environmentId:  string
  flagId:         string
  revision:       number
  state:          'present'
  data:           FlagConfigResponse
}

{
  schemaVersion: number
  appId:          string
  environmentId:  string
  flagId:         string
  revision:       number
  state:          'deleted'
}
```

A Flag Configuration write replaces the snapshot with a higher-revision `present` value. Deletion
writes a higher-revision tombstone before removing the evaluation snapshot, so stale Workers KV
reads cannot make the deleted Flag Configuration authoritative again. The isolate-local
write-through cache retains the tombstone for at most 60 seconds and removes it once KV returns an
equal or newer revision. The KV tombstone expires after 62 seconds, matching ADR-0052's accepted
initial-refetch-plus-five-retries propagation window. After expiry, the missing snapshot falls back
to authoritative D1; because the Flag row is gone, the read returns `FLAG_NOT_FOUND` and does not
repair the snapshot.

`ResolvedTargetingRule` contains concrete Conditions and cannot contain `segmentId`. Evaluation
projection writes resolve authoring Segment references; edge evaluation performs no Segment read.
The control-plane snapshot retains the authoring shape.

`schemaVersion` on this flat snapshot is pinned to
`CURRENT_KV_SCHEMA_VERSION` (1), and `revision` is a positive
integer. `data` is `FlagConfigResponse`, which retains authoring Segment references. Only the
separate evaluation `FlagConfigKV` and Run snapshots require `ResolvedTargetingRule`.

### RunConfigKV

```
{
  id:                  string
  experimentId:        string
  salt:                string
  allocation:          Record<string, number>  // variantName -> percentage
  variantSet:          Variant[]
  targetingRules:      ResolvedTargetingRule[]  // resolved snapshot frozen at Start; [] = all eligible
  configHash:          string
  startedAt:           string  // ISO 8601
}
```

`allocation` is keyed by Variant **name** and `targetingRules` is the resolved rule snapshot, mirroring
the Run leaf exactly — the edge evaluates eligibility from the frozen rules and buckets by name without
resolving a Segment or joining ids at read time. `configHash` in KV equals the D1 Run's `configHash`.

Note: `targetingKey` is NOT in `RunConfigKV` — it lives on Experiment. Edge evaluate and ingest read
it from `ExperimentConfigKV` and read `RunConfigKV` only when `ExperimentConfigKV.liveRunId` is
non-null.

### ExperimentConfigKV (added to support edge evaluate)

```
{
  id:               string
  environmentId:    string
  flagId:           string
  targetingKey:     string         // Evaluation Context field name to bucket on (e.g. "userId")
  targetingKeyType: string         // Entity type label stamped as id_type on Exposure (e.g. "user")
  status:           'draft' | 'running' | 'ended' | 'archived'   // lifecycle state; reuses the Experiment leaf's ExperimentStatus
  liveRunId:        string | null
}
```

`status` is carried so the resolved `ExperimentConfig` view (provider-port.md marks it Required) is
hydrated in the one `getExperiment` read — the edge never needs a second resolution to learn whether
the Experiment is live. It reuses the Experiment-leaf `ExperimentStatus` enum, never a redefined set.

`liveRunId` is present-with-null. `null` means no Run is live, so readers must not read
`RunConfigKV`. A non-null value is the only Run id evaluation and ingest readers dereference; missing
or mismatched `RunConfigKV` fails loud. Readers never select the latest D1 Run as a fallback.

### LiveRunKV

```
{
  runId: string
}
```

`live_run:{appId}:{environmentId}:{experimentId}` is an explicit control-plane live signal, written
with the same Start sync that writes `ExperimentConfigKV.liveRunId` and the new `RunConfigKV`, and
deleted with the End sync that reverts `ExperimentConfigKV.liveRunId` to `null`. It exists so
control-plane and proof paths can assert live-Run state without inferring it from D1 history; hot
evaluation and ingest readers still use the `ExperimentConfigKV` → `RunConfigKV` model above.

### CredentialCacheKV

New permanent-Environment writes use payload version 2. Temporary Environment writes use version 3,
which adds the Environment's expiry. Active credentials must carry the owning
Organization so data-plane Evaluation usage cannot infer tenant scope from a
request. Revoked tombstones may retain `organizationId: null` because they only
reject the credential. The evaluation reader still accepts the schema-v1 payload,
marks it unscoped, and fails closed for billing-bearing Evaluation.

Control Plane credential provisioning, rotation, and revocation derive the version, expiry, and
Organization from the D1 Environment and App rows. Callers cannot supply or omit expiry to bypass
it. Billing-bearing Evaluation rejects an unscoped entry until a valid scoped entry is present;
it never accepts an Organization from a request or guesses from an App name.

Client Key entries may carry `rateLimitRps`. New Control Plane writes persist only an exact
enforceable integer (`1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 25, 30, 50, 60, 75, 100`) or `null`. The
Evaluation reader keeps the field numeric so a legacy override such as `80` still parses; the
limiter then fail-closes as typed `RATE_LIMITED` instead of failing auth as `500`.

```
{
  appId:                   string
  environmentId:           string  // credentials are per-Environment (ADR-0027)
  credentialSchemaVersion: 2 | 3
  expiresAt:               string | null  // v3 only, required ISO datetime with offset
  organizationId:           string | null
  kind:                     'api_key' | 'client_key'
  scopes:                   string[]
  originAllowlist?:          string[] | null
  rateLimitRps:            number | null  // write: exact set or null; read: any number
  revoked:                  boolean
  cachedAt:                 string  // ISO 8601
}
```

The strict v2 schema has no `expiresAt`; v3 requires an ISO datetime with a UTC or numeric offset,
or `null`. A malformed string, date without time, missing offset, missing member, or numeric value
fails schema parsing through the existing invalid-blob 5xx response and Worker fault reporter.
It never becomes `ENVIRONMENT_EXPIRED`. Contracts export `CredentialCacheKVSchemaV2` and
`CredentialCacheKVSchemaV3`, their current discriminated union, and the separate legacy v1 reader
schema. Readers retain v1/v2 compatibility. V1 remains unscoped for billing-bearing Evaluation.

Active entries have no KV TTL. Logical expiry is the v3 timestamp; the credential writer refuses
an active write when its Temporary Environment has expired. Shared credential authentication checks
the permanent terminal revocation marker first, then logical expiry before rate limiting or billing.
An expired credential returns `410 ENVIRONMENT_EXPIRED` with ISO `details.expiredAt`; a terminal
marker returns `CREDENTIAL_REVOKED` even if a stale active entry remains. This applies to every
registered Client Key or API Key route, including trusted delegation to Control Plane integration
handlers. Future routes inherit the shared check. See
[credentials](../control-plane/credentials-and-keys.md#kv-hot-validation-cache).

---

## Assignment Store (KV + Durable Object, per ADR-0009 and ADR-0064)

Not a D1 table. The per-Entity Durable Object is the serialized writer; KV is the read replica.

KV key pattern: `assignment:{appId}:{idType}:{targetingKeyHash}` — per-Entity, NO `experimentId`.
One read returns all experiments' holdovers for the Entity. `targetingKeyHash` is derived by the
Assignment Store substrate from the raw Targeting Key; the raw value is never placed in KV.

KV value (Zod-parsed on every read):

```
AssignmentStoreValue = Map<experimentId, {
  runId:   string
  variant: string  // Variant name
}>
```

The Durable Object writer is keyed per Entity, `assignmentWriterName` = `{appId}:{idType}:{targetingKeyHash}`,
the same grain as the KV value. It stores one first-touch winner per `experimentId` and merges each
into the Entity-keyed KV map. Per-Experiment writers would race on that shared map and overwrite
sibling entries (ADR-0064).

Written at first-touch Exposure (NOT at assignment time). `runId` is stamped from the live Run at
fire-time, so holdovers keep their original Run attribution across Run boundaries.

The Durable Object id is derived from the per-Entity writer key. Its `putIfAbsent` is atomic per
Experiment (one winner for concurrent POPs). A KV miss on a later read recomputes the same Variant for
a new Entity, because `assign()` is deterministic. For an Entity held over across a Run boundary it
does not: see the consistency window in
[assignment-store-substrate.md](../platform/assignment-store-substrate.md#consistency-window) (SPL-812).

## Sources

- [../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md](../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md)
- [../../adr/0009-assignment-store-substrate-kv-read-do-write.md](../../adr/0009-assignment-store-substrate-kv-read-do-write.md)
- [../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md)
- [../../adr/0027-environment-is-a-first-class-axis-under-app.md](../../adr/0027-environment-is-a-first-class-axis-under-app.md)
- [../platform/privacy-data-lifecycle.md](../platform/privacy-data-lifecycle.md)
