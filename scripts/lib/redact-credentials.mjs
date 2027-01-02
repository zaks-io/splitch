const CREDENTIAL_PATTERNS = [
  /spl_pat_[A-Za-z0-9]+/g,
  /eyJ[\w-]+\.[\w-]+\.[\w-]*/g,
  /\bBearer\s+[^\s"',]+/gi,
];

/** Removes tokens, and any exact secrets given, from text bound for a log or a report. */
export function redactCredentials(text, secrets = []) {
  let redacted = text;
  for (const secret of secrets) {
    if (secret) redacted = redacted.replaceAll(secret, "[redacted]");
  }
  for (const pattern of CREDENTIAL_PATTERNS) redacted = redacted.replace(pattern, "[redacted]");
  return redacted;
}

/** Evidence is refused, not cleaned: a credential reaching it is a bug to fix at the source. */
export function assertNoCredentials(text, secrets = []) {
  if (redactCredentials(text, secrets) !== text) {
    throw new Error("refusing to write a report that contains a credential");
  }
}
