export interface MigrationFile {
  filename: string;
  sql: string;
}

export interface MigrationHygieneViolation {
  rule: "invalid-filename" | "duplicate-prefix" | "current-timestamp";
  filename: string;
  detail: string;
}

/**
 * First migration sequence number governed by strict prefix uniqueness and
 * ISO 8601 UTC timestamp hygiene. Historical files `0000`–`0047` are already
 * applied to deployed D1 instances and must never be renamed or rewritten.
 */
const STRICT_MIGRATION_PREFIX_START = 48;

/**
 * Closed allowlist of historical duplicate 4-digit prefixes shipped before
 * `0048`. No additional duplicate may be added to any prefix, legacy or new.
 */
const LEGACY_DUPLICATE_PREFIX_FILES: Readonly<Record<string, readonly string[]>> = {
  "0016": ["0016_approval_requests.sql", "0016_experiment_setup_fields.sql"],
  "0019": ["0019_event_definitions.sql", "0019_targeting_rule_segments.sql"],
  "0027": [
    "0027_ratio_metric_operands.sql",
    "0027_sentry_org_scope.sql",
    "0027_targeting_rule_scope_identity.sql",
  ],
  "0028": ["0028_privacy_export_artifacts.sql", "0028_selector_lookup_indexes.sql"],
  "0038": ["0038_metric_retention_horizon.sql", "0038_run_srm_alarms.sql"],
  "0039": ["0039_delivery_scheduler_indexes.sql", "0039_personal_access_tokens.sql"],
  "0046": ["0046_convex_dormant_deployments.sql", "0046_integration_delivery_schedule.sql"],
};

const MIGRATION_FILENAME_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
const CURRENT_TIMESTAMP_PATTERN = /\bCURRENT_TIMESTAMP\b/i;

function skipLineComment(sql: string, start: number): number {
  const nl = sql.indexOf("\n", start + 2);
  return nl === -1 ? sql.length : nl;
}

function skipBlockComment(sql: string, start: number): number {
  const end = sql.indexOf("*/", start + 2);
  return end === -1 ? sql.length : end + 2;
}

function skipSingleQuotedString(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/**
 * Strips SQL `--` line comments, `/* ... *\/` block comments, and single-quoted
 * string literals so hygiene rules inspect executable SQL tokens without false
 * positives on explanatory comments.
 */
export function stripSqlCommentsAndStrings(sql: string): string {
  const out: string[] = [];
  let i = 0;

  while (i < sql.length) {
    if (sql.startsWith("--", i)) {
      i = skipLineComment(sql, i);
      out.push(" ");
    } else if (sql.startsWith("/*", i)) {
      i = skipBlockComment(sql, i);
      out.push(" ");
    } else if (sql[i] === "'") {
      i = skipSingleQuotedString(sql, i);
      out.push("''");
    } else {
      out.push(sql[i] ?? "");
      i += 1;
    }
  }

  return out.join("");
}

function isAllowedLegacyDuplicate(prefix: string, sortedFilenames: string[]): boolean {
  if (Number(prefix) >= STRICT_MIGRATION_PREFIX_START) return false;
  const allowed = LEGACY_DUPLICATE_PREFIX_FILES[prefix];
  if (!allowed || sortedFilenames.length !== allowed.length) return false;
  return sortedFilenames.every((name, idx) => name === allowed[idx]);
}

function collectDuplicatePrefixViolations(
  byPrefix: Map<string, string[]>,
): MigrationHygieneViolation[] {
  const violations: MigrationHygieneViolation[] = [];

  for (const [prefix, filenames] of [...byPrefix.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (filenames.length <= 1) continue;
    const sorted = [...filenames].sort();
    if (isAllowedLegacyDuplicate(prefix, sorted)) continue;

    for (const filename of sorted) {
      violations.push({
        rule: "duplicate-prefix",
        filename,
        detail: `duplicate numeric prefix ${prefix} shared by ${sorted.join(", ")}`,
      });
    }
  }

  return violations;
}

function checkTimestampHygiene(
  file: MigrationFile,
  prefixNum: number,
): MigrationHygieneViolation | null {
  if (prefixNum < STRICT_MIGRATION_PREFIX_START) return null;
  if (!CURRENT_TIMESTAMP_PATTERN.test(stripSqlCommentsAndStrings(file.sql))) return null;
  return {
    rule: "current-timestamp",
    filename: file.filename,
    detail:
      "uses CURRENT_TIMESTAMP (space-separated UTC); use strftime('%Y-%m-%dT%H:%M:%fZ', 'now') instead",
  };
}

export function validateMigrationHygiene(
  files: readonly MigrationFile[],
): MigrationHygieneViolation[] {
  const violations: MigrationHygieneViolation[] = [];
  const byPrefix = new Map<string, string[]>();

  for (const file of files) {
    const match = MIGRATION_FILENAME_PATTERN.exec(file.filename);
    const prefix = match?.[1];
    if (!prefix) {
      violations.push({
        rule: "invalid-filename",
        filename: file.filename,
        detail: "must match /^\\d{4}_[a-z0-9_]+\\.sql$/",
      });
      continue;
    }

    const existing = byPrefix.get(prefix) ?? [];
    existing.push(file.filename);
    byPrefix.set(prefix, existing);

    const timestampViolation = checkTimestampHygiene(file, Number(prefix));
    if (timestampViolation) violations.push(timestampViolation);
  }

  return [...violations, ...collectDuplicatePrefixViolations(byPrefix)];
}
