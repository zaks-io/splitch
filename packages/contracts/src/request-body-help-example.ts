import type { z } from "zod";
import {
  describeObjectFields,
  type RequestBodyFieldHelp,
  unwrapField,
  zodDef,
  zodDefType,
  zodElement,
  zodLiteralValues,
  zodOptions,
  zodValueType,
} from "./request-body-help-unwrap";

/** Build one concrete request-body example for help (no secrets). */
export function exampleForObject(
  schema: z.ZodObject,
  fields: readonly RequestBodyFieldHelp[],
): Record<string, unknown> {
  const example = buildExampleCandidate(schema, fields);
  assertExampleParses(schema, example);
  return example;
}

export function buildExampleCandidate(
  schema: z.ZodObject,
  fields: readonly RequestBodyFieldHelp[],
): Record<string, unknown> {
  const requiredNames = new Set(
    fields.filter((field) => field.required).map((field) => field.name),
  );
  // Include shallow optionals when the body is all-optional, or when the only
  // required field is idempotency_key (otherwise Policy-gated patches look like no-ops).
  const includeOptionals =
    requiredNames.size === 0 || (requiredNames.size === 1 && requiredNames.has("idempotency_key"));
  const optionalNames = includeOptionals ? optionalExampleFieldNames(fields) : null;
  const byName = new Map(fields.map((field) => [field.name, field]));
  const example: Record<string, unknown> = {};
  for (const [name, fieldSchema] of Object.entries(schema.shape)) {
    const { required, inner } = unwrapField(fieldSchema as z.ZodTypeAny);
    if (!required && !(optionalNames?.has(name) ?? false)) continue;
    const help = byName.get(name);
    example[name] =
      help?.defaultValue !== undefined ? help.defaultValue : exampleValue(inner, name);
  }
  // Cross-field refinements (e.g. baseline required when metricKind is continuous)
  // name optional siblings. Fill those until the example parses or no progress.
  fillExampleFromParseIssues(schema, fields, example);
  return example;
}

function fillExampleFromParseIssues(
  schema: z.ZodObject,
  fields: readonly RequestBodyFieldHelp[],
  example: Record<string, unknown>,
): void {
  const byName = new Map(fields.map((field) => [field.name, field]));
  for (let attempt = 0; attempt < fields.length; attempt += 1) {
    const parsed = schema.safeParse(example);
    if (parsed.success) return;
    if (!addMissingIssueFields(schema, byName, example, parsed.error.issues)) return;
  }
}

function addMissingIssueFields(
  schema: z.ZodObject,
  byName: Map<string, RequestBodyFieldHelp>,
  example: Record<string, unknown>,
  issues: readonly { path: PropertyKey[] }[],
): boolean {
  let added = false;
  for (const issue of issues) {
    const name = issue.path[0];
    if (typeof name !== "string" || example[name] !== undefined) continue;
    const fieldSchema = schema.shape[name] as z.ZodTypeAny | undefined;
    if (!fieldSchema) continue;
    const help = byName.get(name);
    const { inner } = unwrapField(fieldSchema);
    example[name] =
      help?.defaultValue !== undefined ? help.defaultValue : exampleValue(inner, name);
    added = true;
  }
  return added;
}

export function assertExampleParses(schema: z.ZodTypeAny, example: Record<string, unknown>): void {
  const parsed = schema.safeParse(example);
  if (parsed.success) return;
  const issue = parsed.error.issues[0];
  throw new Error(
    `request-body-help: derived example failed schema validation` +
      (issue ? ` at ${issue.path.join(".") || "(root)"}: ${issue.message}` : ""),
  );
}

function exampleValue(schema: z.ZodTypeAny, fieldName: string): unknown {
  const { inner } = unwrapField(schema);
  const examples = inner.meta()?.examples;
  if (Array.isArray(examples) && examples.length > 0) return examples[0];
  const type = zodDefType(inner);
  switch (type) {
    case "string":
      return exampleString(inner, fieldName);
    case "number":
    case "int":
      return exampleNumber(inner);
    case "boolean":
      return true;
    case "null":
      return null;
    case "unknown":
    case "any":
      return null;
    case "literal":
      return literalExample(inner);
    case "enum":
      return enumExample(inner);
    case "array":
      return arrayExample(inner, fieldName);
    case "record":
      return recordExample(inner);
    case "object":
      return exampleForObject(inner as z.ZodObject, describeObjectFields(inner as z.ZodObject));
    case "union":
    case "xor":
      return unionExample(inner, fieldName);
    case "nullable":
      // Prefer null over inventing a scalar — clearer for optional nullable fields.
      return null;
    default:
      throw new Error(
        `request-body-help: unsupported Zod type "${type ?? "undefined"}" for example generation`,
      );
  }
}

/**
 * Prefer constrained scalars, enums, arrays, and records. Skip nested object
 * shapes and unconstrained string/number fields so idempotency-only Examples
 * stay copy-pasteable without domain-confused placeholder values.
 *
 * Nullable optionals are skipped for the same reason: null means "engine
 * default", so the Example would have to invent the non-null branch, and
 * whether that branch is legal usually depends on a sibling field. A Metric's
 * `winsorize` is only accepted on a non-binomial `kind`, so `{"kind":
 * "binomial","winsorize":true}` parses against the schema and then 400s.
 */
function optionalExampleFieldNames(fields: readonly RequestBodyFieldHelp[]): Set<string> {
  const preferred = fields.filter((field) => {
    if (field.name === "idempotency_key") return false;
    return isConstrainedOptionalLabel(field.typeLabel);
  });
  const names = preferred.length > 0 ? preferred : fields.slice(0, 1);
  return new Set(names.map((field) => field.name));
}

function isConstrainedOptionalLabel(label: string): boolean {
  if (label.startsWith("{ ")) return false;
  if (label.includes("}[]")) return false;
  if (label === "string" || label === "number") return false;
  if (label.startsWith("number |")) return false;
  if (label.startsWith("string |")) return false;
  if (label.endsWith("| null")) return false;
  return true;
}

/** Fixtures only for open-vocabulary strings whose field name is not schema-valid. */
const EXAMPLE_STRINGS: Readonly<Record<string, string>> = {
  dataWatermark: "2026-01-01T00:00:00.000Z",
  expectedResultToken: `sha256:${"a".repeat(64)}`,
  idempotencyKey: "idem-1",
  idempotency_key: "idem-1",
  targetingKey: "userId",
  targetingKeyType: "user",
  // Personal Access Token grant target; a canonical `app:app_…` id would be an
  // invented placeholder, while `all` is a real, copy-pasteable value.
  target: "all",
};

/**
 * A formatted string carries its own vocabulary, so the field name is not
 * consulted: `installationId` under `z.uuid()` needs a UUID, and the `<name>_1`
 * shape the name heuristic produces fails the schema it is meant to illustrate.
 */
const EXAMPLE_FORMATS: Readonly<Record<string, string>> = {
  datetime: "2026-01-01T00:00:00.000Z",
  iso_datetime: "2026-01-01T00:00:00.000Z",
  uuid: "018f2b7c-3c9a-7b3e-9a52-0c1d2e3f4a5b",
};

function exampleString(schema: z.ZodTypeAny, fieldName: string): string {
  const format = zodDef(schema).format;
  const formatted = typeof format === "string" ? EXAMPLE_FORMATS[format] : undefined;
  if (formatted) return formatted;
  const known = EXAMPLE_STRINGS[fieldName];
  if (known) return known;
  const lower = fieldName.toLowerCase();
  if (lower.includes("origin") || lower.includes("allowlist") || lower.endsWith("url")) {
    return "https://app.example.com";
  }
  if (fieldName.endsWith("Id") || fieldName === "id") {
    return `${fieldName.replace(/Id$/, "") || "id"}_1`;
  }
  if (fieldName.endsWith("Ids")) return `${fieldName.slice(0, -3)}_1`;
  return fieldName;
}

/** Prefer schema bounds; never special-case field names (SPL-309 review). */
function exampleNumber(schema: z.ZodTypeAny): number {
  return numberFromChecks(schema) ?? 1;
}

function numberFromChecks(schema: z.ZodTypeAny): number | undefined {
  const { min, max } = numberBounds(schema);
  if (min !== undefined && max !== undefined) return (min + max) / 2;
  if (min !== undefined) return min;
  if (max !== undefined) return max;
  return undefined;
}

function numberBounds(schema: z.ZodTypeAny): { min?: number; max?: number } {
  const bounds = readNumberBounds(schema);
  const minBound = bounds.find((bound) => bound.kind === "min");
  const maxBound = bounds.find((bound) => bound.kind === "max");
  return {
    ...(minBound ? { min: minBound.inclusive ? minBound.value : minBound.value + 1 } : {}),
    ...(maxBound ? { max: maxBound.inclusive ? maxBound.value : maxBound.value - 1 } : {}),
  };
}

function readNumberBounds(
  schema: z.ZodTypeAny,
): readonly { kind: "min" | "max"; value: number; inclusive: boolean }[] {
  const checks = zodDef(schema).checks as
    | readonly { _zod?: { def?: { check?: string; value?: number; inclusive?: boolean } } }[]
    | undefined;
  const bounds: { kind: "min" | "max"; value: number; inclusive: boolean }[] = [];
  for (const check of checks ?? []) {
    const def = check._zod?.def;
    if (typeof def?.value !== "number") continue;
    if (def.check === "greater_than") {
      bounds.push({ kind: "min", value: def.value, inclusive: def.inclusive !== false });
    }
    if (def.check === "less_than") {
      bounds.push({ kind: "max", value: def.value, inclusive: def.inclusive !== false });
    }
  }
  return bounds;
}

function arrayMin(schema: z.ZodTypeAny): number {
  const checks = zodDef(schema).checks as
    | readonly { _zod?: { def?: { check?: string; minimum?: number } } }[]
    | undefined;
  for (const check of checks ?? []) {
    const def = check._zod?.def;
    if (def?.check === "min_length" && typeof def.minimum === "number") return def.minimum;
  }
  return 0;
}

function literalExample(schema: z.ZodTypeAny): unknown {
  return zodLiteralValues(schema)[0] ?? null;
}

function enumExample(schema: z.ZodTypeAny): unknown {
  const options = (schema as z.ZodEnum).options as readonly unknown[];
  return options[0] ?? null;
}

function arrayExample(schema: z.ZodTypeAny, fieldName: string): unknown[] {
  const element = zodElement(schema);
  const elementInner = unwrapField(element).inner;
  if (arrayMin(schema) > 0 || zodDefType(elementInner) === "object") {
    return [exampleValue(element, fieldName)];
  }
  return [];
}

function recordExample(schema: z.ZodTypeAny): Record<string, unknown> {
  const valueType = zodValueType(schema);
  return {
    control: exampleValue(valueType, "control"),
    treatment: exampleValue(valueType, "treatment"),
  };
}

function unionExample(schema: z.ZodTypeAny, fieldName: string): unknown {
  const ranked = [...zodOptions(schema)].sort(
    (left, right) =>
      unionExampleRank(unwrapField(left).inner) - unionExampleRank(unwrapField(right).inner),
  );
  const first = ranked[0];
  return first === undefined ? null : exampleValue(first, fieldName);
}

function unionExampleRank(schema: z.ZodTypeAny): number {
  const type = zodDefType(schema);
  if (type === "union" || type === "xor") {
    return Math.min(
      ...zodOptions(schema).map((option) => unionExampleRank(unwrapField(option).inner)),
    );
  }
  switch (type) {
    case "boolean":
      return 0;
    case "enum":
    case "literal":
      return 1;
    case "number":
    case "int":
      return 2;
    case "string":
      return 3;
    case "object":
    case "record":
      return 4;
    case "array":
      return 5;
    case "null":
      return 6;
    default:
      return 7;
  }
}
