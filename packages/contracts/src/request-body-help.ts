import type { z } from "zod";
import { jsonMediaTypeSchema } from "./openapi-route";
import {
  assertExampleParses,
  buildExampleCandidate,
  exampleForObject,
} from "./request-body-help-example";
import {
  describeObjectFields,
  type RequestBodyFieldHelp,
  unwrapField,
  unwrapToObject,
  zodDefType,
} from "./request-body-help-unwrap";
import {
  CreateMetricRequestSchema,
  CreateMetricRuntimeBodySchema,
} from "./resource-envelopes-account";
import { getRoute } from "./route-registry";

/**
 * Derive CLI/MCP `--body-json` help from the route's request-body Zod schema
 * (ADR-0025). Help text is never hand-copied from field lists — callers render
 * {@link describeRequestBody} so a schema change changes help automatically.
 */

export type { RequestBodyFieldHelp };

export interface RequestBodyHelp {
  readonly fields: readonly RequestBodyFieldHelp[];
  /** One concrete body that satisfies the schema (no secrets). */
  readonly example: unknown;
  /** One body per discriminator value, including the primary example. */
  readonly examples?: readonly Record<string, unknown>[];
}

/** OpenAPI JSON body schema for a registered operation, when the route has one. */
export function requestBodySchemaForOperation(operationId: string): z.ZodTypeAny | undefined {
  const schema = jsonMediaTypeSchema(getRoute(operationId)?.openapi.request?.body?.content);
  return isZodType(schema) ? schema : undefined;
}

/** Field list + example body derived from a Zod request schema. */
export function describeRequestBody(schema: z.ZodTypeAny): RequestBodyHelp {
  if (schema === CreateMetricRequestSchema) return metricCreateHelp();
  const objectSchema = unwrapToObject(schema);
  if (!objectSchema) {
    const type = zodDefType(unwrapField(schema).inner);
    throw new Error(
      `request-body-help: request body must be a Zod object (got ${type ?? "unknown"}; ADR-0036)`,
    );
  }
  const fields = describeObjectFields(objectSchema);
  return { fields, example: exampleForObject(objectSchema, fields) };
}

function isZodType(value: unknown): value is z.ZodTypeAny {
  return Boolean(value && typeof value === "object" && "safeParse" in value);
}

export function metricCreateHelp() {
  const variants = CreateMetricRequestSchema.options.map((schema) => {
    const fields = describeObjectFields(schema);
    const kind = schema.shape.kind.value;
    const example = {
      ...buildExampleCandidate(schema, fields),
      name: `Purchase ${kind}`,
      key: `purchase-${kind}`,
    };
    assertExampleParses(CreateMetricRequestSchema, example);
    return { kind, fields, example };
  });
  const fields = describeObjectFields(CreateMetricRuntimeBodySchema).map((field) => {
    if (field.required) return field;
    const requiredFor = variants.flatMap(({ kind, fields }) =>
      fields.some((item) => item.name === field.name && item.required) ? [kind] : [],
    );
    return requiredFor.length ? { ...field, requiredFor } : field;
  });
  const examples = variants.map(({ example }) => example);
  return { fields, example: examples[0], examples };
}
