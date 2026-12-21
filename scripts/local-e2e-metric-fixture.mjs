import { createHash } from "node:crypto";

export function metricSeed(createdAt) {
  return `-- SPL-369: migration 0019 replaced the Metric's free-text \`event_name\` with an
-- \`event_definition_id\` FK into \`event_definitions\`. Seed the Event Definitions
-- a legacy Metric would carry after that migration's own backfill (state
-- 'incomplete', no published Version) rather than pointing at a dangling id.
INSERT INTO event_definitions (id, app_id, name, family, display_name, state, current_published_version_id, created_at, updated_at, created_by, updated_by) VALUES
  ('event_def_checkout_completed_e2e', 'app_checkout_e2e', 'checkout_completed', 'metric', 'Checkout completed', 'incomplete', NULL, '${createdAt}', '${createdAt}', 'user_local_e2e', 'user_local_e2e'),
  ('event_def_checkout_succeeded_e2e', 'app_checkout_e2e', 'checkout_succeeded', 'metric', 'Checkout succeeded', 'incomplete', NULL, '${createdAt}', '${createdAt}', 'user_local_e2e', 'user_local_e2e'),
  ('event_def_order_value_recorded_e2e', 'app_checkout_e2e', 'order_value_recorded', 'metric', 'Order value recorded', 'incomplete', NULL, '${createdAt}', '${createdAt}', 'user_local_e2e', 'user_local_e2e'),
  ('event_def_checkout_error_e2e', 'app_checkout_e2e', 'checkout_error', 'metric', 'Checkout error', 'incomplete', NULL, '${createdAt}', '${createdAt}', 'user_local_e2e', 'user_local_e2e'),
  ('event_def_checkout_opened_e2e', 'app_checkout_e2e', 'checkout_opened', 'metric', 'Checkout opened', 'incomplete', NULL, '${createdAt}', '${createdAt}', 'user_local_e2e', 'user_local_e2e');
${billingEventsSeed(createdAt)}
INSERT INTO metrics (id, app_id, key, name, kind, event_definition_id, created_at, created_by) VALUES
  ('checkout-conversion', 'app_checkout_e2e', 'checkout-conversion', 'Checkout conversion', 'binomial', 'event_def_checkout_completed_e2e', '${createdAt}', 'user_local_e2e'),
  ('checkout-reliability', 'app_checkout_e2e', 'checkout-reliability', 'Checkout reliability', 'binomial', 'event_def_checkout_succeeded_e2e', '${createdAt}', 'user_local_e2e'),
  ('metric_setup_goal_e2e', 'app_checkout_e2e', 'setup-goal', 'Checkout conversion', 'binomial', 'event_def_checkout_completed_e2e', '${createdAt}', 'user_local_e2e'),
  ('metric_setup_secondary_e2e', 'app_checkout_e2e', 'setup-secondary', 'Order value', 'binomial', 'event_def_order_value_recorded_e2e', '${createdAt}', 'user_local_e2e'),
  ('metric_setup_guardrail_e2e', 'app_checkout_e2e', 'setup-guardrail', 'Checkout errors', 'binomial', 'event_def_checkout_error_e2e', '${createdAt}', 'user_local_e2e'),
  ('metric_setup_activation_e2e', 'app_checkout_e2e', 'setup-activation', 'Checkout opened', 'binomial', 'event_def_checkout_opened_e2e', '${createdAt}', 'user_local_e2e');
UPDATE metrics SET downside_threshold_pct = -10 WHERE id IN ('checkout-reliability', 'metric_setup_guardrail_e2e');`;
}

function billingEventsSeed(now) {
  return [
    ["signup", "signed_up", "Signed up", []],
    [
      "order",
      "order_completed",
      "Order completed",
      [
        {
          maximum: 1000,
          minimum: 0,
          name: "quantity",
          numberKind: "count",
          required: true,
          type: "number",
        },
      ],
    ],
    [
      "purchase",
      "purchase_completed",
      "Purchase completed",
      [
        {
          maximum: 1000000,
          minimum: 0,
          name: "amount",
          numberKind: "amount",
          required: true,
          type: "number",
        },
      ],
    ],
  ]
    .map(([key, name, displayName, fields]) => {
      const id = `event_def_${key}_e2e`;
      const version = `version_${key}_e2e`;
      const hash = createHash("sha256")
        .update(JSON.stringify({ dimensions: [], entityType: "user", fields }))
        .digest("hex");
      return `INSERT INTO event_definitions (id, app_id, name, family, display_name, state, current_published_version_id, created_at, updated_at, created_by, updated_by) VALUES
  ('${id}', 'app_billing_e2e', '${name}', 'metric', '${displayName}', 'published', '${version}', '${now}', '${now}', 'user_local_e2e', 'user_local_e2e');
INSERT INTO event_definition_versions (id, app_id, event_definition_id, version, schema_hash, entity_type, fields, dimensions, published_at, published_by) VALUES
  ('${version}', 'app_billing_e2e', '${id}', 1, 'sha256:${hash}', 'user', '${JSON.stringify(fields)}', '[]', '${now}', 'user_local_e2e');`;
    })
    .join("\n");
}
