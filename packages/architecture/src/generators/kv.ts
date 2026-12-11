import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { generatedHeader, identifier, markdown, quoted } from "../c4";
import { architectureDir } from "../workspace";
import type { Generator } from "./generator";

const source = "packages/contracts/src/storage-keys-kv.ts";

interface Storage {
  parent: string;
  schema: string;
  schemaPath?: string;
}

const configStore = "splitch.kv.config-store";
const credentialStore = "splitch.kv.credential-store";
const credentialSchema = "KV envelope containing CredentialCacheKVSchema.";
const storage: Record<string, Storage> = {
  configSnapshotKey: {
    parent: configStore,
    schema: "Immutable version-addressed ConfigSnapshot JSON for one App and Environment.",
    schemaPath: "../../../contracts/src/config-snapshot.ts",
  },
  flagConfigKey: { parent: configStore, schema: "KV envelope containing FlagConfigKVSchema." },
  controlPlaneFlagConfigKey: {
    parent: configStore,
    schema:
      "Versioned JSON with App, Environment, and Flag IDs, revision, and state. The present state adds the Flag Configuration result under data.",
    schemaPath: "../../../../apps/control-plane-api/src/config-store-kv.ts",
  },
  runConfigKey: { parent: configStore, schema: "KV envelope containing RunConfigKVSchema." },
  experimentConfigKey: {
    parent: configStore,
    schema: "KV envelope containing ExperimentConfigKVSchema.",
  },
  eventDefinitionConfigKey: {
    parent: configStore,
    schema:
      "KV envelope containing EventDefinitionHotConfigSchema, an Event Definition and its current Version.",
    schemaPath: "../../../contracts/src/event-definition.ts",
  },
  activationConfigKey: {
    parent: configStore,
    schema: "KV envelope containing ActivationConfigKVSchema.",
  },
  liveRunKey: { parent: configStore, schema: "KV envelope containing LiveRunKVSchema." },
  clientKeyCacheKey: { parent: credentialStore, schema: credentialSchema },
  apiKeyCacheKey: { parent: credentialStore, schema: credentialSchema },
  credentialRevocationCacheKey: {
    parent: credentialStore,
    schema:
      "Terminal revocation marker stored as the TERMINAL_CREDENTIAL_REVOCATION_MARKER string.",
    schemaPath: "../../../contracts/src/storage-keys-kv.ts",
  },
  memberProfileCacheKey: {
    parent: "splitch.kv.session-store",
    schema: "MemberProfileCacheSchema JSON with a verified email address.",
  },
  assignmentKey: {
    parent: "splitch.kv.assignments",
    schema:
      "KV envelope containing AssignmentStoreValueSchema, a record keyed by Experiment ID with a Run ID and Variant for each entry.",
  },
  appEntityIdentityKey: {
    parent: "splitch.control-plane-api.config-store-writer",
    schema: "Wrapped App identity record JSON. Durable Object storage holds the identity epochs.",
    schemaPath: "../../../privacy/src/app-identity-record.ts",
  },
};

function argumentsByBuilder(path: string): Map<string, string[]> {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  return new Map(
    file.statements
      .filter(ts.isFunctionDeclaration)
      .flatMap((node) =>
        node.name
          ? [[node.name.text, node.parameters.map(({ name }) => `{${name.getText(file)}}`)]]
          : [],
      ),
  );
}

export async function kvBuilders() {
  const path = join(architectureDir, "../..", source);
  const exports: Record<string, unknown> = await import(pathToFileURL(path).href);
  const args = argumentsByBuilder(path);
  return Object.keys(exports)
    .sort()
    .flatMap((name) => {
      const builder = exports[name];
      if (typeof builder !== "function") return [];
      const parameters = args.get(name);
      if (!parameters) throw new Error(`KV builder ${name}: no authored parameter names`);
      const key: unknown = builder(...parameters);
      if (typeof key !== "string") throw new Error(`KV builder ${name}: expected a string key`);
      return [{ name, key }];
    });
}

export function kvStorage(name: string): Storage {
  const entry = storage[name];
  if (!entry) throw new Error(`KV builder ${name} has no modeled namespace and value schema`);
  return entry;
}

export const kvGenerator: Generator = {
  output: "model/data/kv-keys.gen.c4",
  async render() {
    const builders = await kvBuilders();
    const missing = Object.keys(storage).find(
      (name) => !builders.some((builder) => builder.name === name),
    );
    if (missing) throw new Error(`Modeled KV builder ${missing} is absent from ${source}`);
    const grouped = new Map<string, typeof builders>();
    for (const builder of builders) {
      const parent = kvStorage(builder.name).parent;
      const group = grouped.get(parent) ?? [];
      group.push(builder);
      grouped.set(parent, group);
    }
    return [
      generatedHeader(source),
      "model {",
      ...[...grouped].flatMap(([parent, group]) => [
        `  extend ${parent} {`,
        ...group.flatMap(({ name, key }) => [
          `    ${identifier(name)} = keyFamily ${quoted(name)} {`,
          "      #generated",
          `      summary ${quoted(key)}`,
          `      description ${markdown([`Key pattern \`${key}\``, "", kvStorage(name).schema], "      ")}`,
          '      link ../../../contracts/src/storage-keys-kv.ts "Key builders"',
          `      link ${kvStorage(name).schemaPath ?? "../../../contracts/src/storage-schemas-kv.ts"} "Value schema"`,
          "    }",
        ]),
        "  }",
      ]),
      "}",
      "",
    ].join("\n");
  },
};
