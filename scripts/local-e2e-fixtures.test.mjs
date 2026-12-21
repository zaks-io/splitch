import assert from "node:assert/strict";
import test from "node:test";
import { LOCAL_E2E_ANALYSIS_INPUTS } from "./local-e2e-analysis-inputs.mjs";
import {
  LOCAL_E2E_D1_SEED,
  LOCAL_E2E_FIXTURE_CONTRACT,
  LOCAL_E2E_MEMBER_PROFILES,
  LOCAL_E2E_PROFILELESS_USER_ID,
  LOCAL_E2E_RECRUIT_USER_ID,
  localE2eMemberSession,
  localE2eSession,
  memberProfileKey,
} from "./local-e2e-fixtures.mjs";

const expiresAt = 2_000_000_000;

// The Panel routes on the Organization slug, so a seeded slug that disagrees with
// the contract sends every `/:orgSlug/...` Playwright navigation to a 404 that
// looks like an application bug. The seed once carried an `-e2e` suffix the
// contract and the session blobs did not.
test("seeded Organization slugs match the contract the Panel routes on", () => {
  const organizationsInsert = LOCAL_E2E_D1_SEED.match(/INSERT INTO organizations[^;]*;/)?.[0];
  assert.ok(organizationsInsert, "the seed must insert Organizations");
  const seeded = [...organizationsInsert.matchAll(/\('(org_\w+)', '[^']*', '([^']*)'/g)].map(
    ([, id, slug]) => ({ id, slug }),
  );
  assert.deepEqual(seeded, [
    { id: "org_acme_e2e", slug: "acme-labs" },
    { id: "org_orbit_e2e", slug: "orbit-tools" },
  ]);

  const contract = LOCAL_E2E_FIXTURE_CONTRACT.organization;
  assert.equal(seeded.find(({ id }) => id === contract.id)?.slug, contract.slug);

  // The session blobs carry the slug the Panel resolves scope from; a mismatch
  // there is the same navigation failure by a different route.
  for (const session of [localE2eSession(expiresAt), localE2eMemberSession(expiresAt)]) {
    for (const org of session.orgs) {
      assert.equal(seeded.find(({ id }) => id === org.orgId)?.slug, org.orgSlug);
    }
  }
});

/**
 * A seeded membership without a profile proves the normal pre-login state. The
 * roster must keep that row without fabricating an email.
 */
test("the roster fixture includes exactly one member without a cached profile", () => {
  const membershipsInsert = LOCAL_E2E_D1_SEED.match(/INSERT INTO org_memberships[^;]*;/)?.[0];
  assert.ok(membershipsInsert, "the seed must insert Org memberships");
  const seededUserIds = [...membershipsInsert.matchAll(/\('org_\w+', '(user_\w+)'/g)].map(
    ([, userId]) => userId,
  );
  assert.ok(seededUserIds.length >= 3);

  const withoutProfiles = seededUserIds.filter((userId) => !LOCAL_E2E_MEMBER_PROFILES[userId]);
  assert.deepEqual(withoutProfiles, [LOCAL_E2E_PROFILELESS_USER_ID]);
  // The person the Members screen adds must start outside every Organization.
  assert.equal(seededUserIds.includes(LOCAL_E2E_RECRUIT_USER_ID), false);
  assert.ok(LOCAL_E2E_MEMBER_PROFILES[LOCAL_E2E_RECRUIT_USER_ID]);
  assert.equal(memberProfileKey("user_x"), "member-profile:user_x");
});

// A Run freezes the Variant set it allocates over. If that frozen set does not
// contain the Experiment's default Variant, the Run has no baseline to measure
// lift against and every Results read fails loudly. The seed once shared one
// Flag's Variants across five Experiments and hid exactly that.
test("every seeded Run freezes a Variant set containing its Experiment's control", () => {
  const defaultVariantByExperiment = new Map(
    [...LOCAL_E2E_D1_SEED.matchAll(/\('(experiment_\w+)'(?:, '[^']*'){8}, (?:'(\w+)'|NULL),/g)].map(
      ([, experimentId, variantId]) => [experimentId, variantId],
    ),
  );
  assert.ok(defaultVariantByExperiment.size >= 6);

  const runs = [
    ...LOCAL_E2E_D1_SEED.matchAll(
      /\('(run_\w+)', '\w+', '\w+', '(experiment_\w+)'[\s\S]*?'(\[\{"id":[^']*\])'/g,
    ),
  ];
  assert.ok(runs.length >= 6);

  for (const [, runId, experimentId, variantSetJson] of runs) {
    const control = defaultVariantByExperiment.get(experimentId);
    assert.ok(control, `${runId} points at unseeded ${experimentId}`);
    const names = JSON.parse(variantSetJson).map((variant) => variant.id);
    assert.ok(names.includes(control), `${runId} froze a set without ${control}`);
  }
});

// SPL-189: the one seeded Run the Results tab's unresolvable-Control alert is
// proven against. Unlike every other Run above, its frozen control_variant_id
// must NOT resolve inside its own variant_set — that is what makes the failure
// genuine instead of a mocked component state. It also carries the SRM
// fixture's exact imbalance, so this single Run fires both alert cards at once.
test("the integrity fixture Run freezes a Control absent from its own Variant set", () => {
  const runMatch = LOCAL_E2E_D1_SEED.match(
    /\('run_checkout_integrity_e2e', '\w+', '\w+', 'experiment_checkout_integrity_e2e'[\s\S]*?'(\[\{"id":[^']*\])', '([^']+)',/,
  );
  assert.ok(runMatch, "the seed must insert the integrity Run");
  const [, variantSetJson, controlVariantId] = runMatch;
  const variantIds = JSON.parse(variantSetJson).map((variant) => variant.id);
  assert.ok(variantIds.length > 0);
  assert.equal(
    variantIds.includes(controlVariantId),
    false,
    "the integrity Run's frozen Control must be absent from its own Variant set",
  );

  const inputByRun = new Map(LOCAL_E2E_ANALYSIS_INPUTS.map((fixture) => [fixture.runId, fixture]));
  assert.deepEqual(inputByRun.get("run_checkout_integrity_e2e")?.counts, {
    control: 210,
    treatment: 90,
  });
});

// See experiment-start-commit and experiment-start-analysis. Only guardrails
// freeze a treatment and threshold. Mid-Run measurement edits read both.
test("D1 Run decision families hold MetricRefs and guardrails freeze the threshold", () => {
  const runs = [
    ...LOCAL_E2E_D1_SEED.matchAll(/\('run_(\w+)', [^\n]+?, 0\.95, '([^']+)', '([^']+)'/g),
  ];
  assert.ok(runs.length >= 6);
  const guards = [];
  for (const [, run, family, guardrails] of runs) {
    for (const ref of JSON.parse(family)) {
      assert.deepEqual(Object.keys(ref), ["metricId"]);
      assert.equal(typeof ref.metricId, "string");
    }
    for (const guard of JSON.parse(guardrails)) {
      assert.deepEqual(guard, {
        metric_id:
          run === "checkout_setup_e2e" ? "metric_setup_guardrail_e2e" : "checkout-reliability",
        variant: "treatment",
        downside_threshold_pct: -10,
        guardrail_locked_at_run_start: true,
        threshold_locked_at_run_start: true,
      });
      guards.push(run);
    }
  }
  assert.deepEqual(guards.sort(), ["checkout_guardrail_e2e", "checkout_setup_e2e"]);
});

test("Experiment Metric references retain the MetricRef shape", () => {
  const decisions = [...LOCAL_E2E_D1_SEED.matchAll(/'(\[\{"metricId":[^']*\])'/g)];
  assert.ok(decisions.length >= 6);
  for (const [, json] of decisions) {
    for (const ref of JSON.parse(json)) {
      assert.deepEqual(Object.keys(ref), ["metricId"]);
      assert.equal(typeof ref.metricId, "string");
    }
  }
});
