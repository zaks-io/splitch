import { describe, expect, it } from "vitest";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_SHAPE_MESSAGE,
  IdempotencyKeySchema,
} from "./persisted-field-limits";

describe("persisted field limits", () => {
  it("shares the header idempotency bound and printable-ASCII policy", () => {
    expect(IdempotencyKeySchema.safeParse("a".repeat(IDEMPOTENCY_KEY_MAX_LENGTH)).success).toBe(
      true,
    );
    expect(IdempotencyKeySchema.safeParse("a".repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1)).success).toBe(
      false,
    );
    expect(IdempotencyKeySchema.safeParse("abc 123").success).toBe(false);
    const spaced = IdempotencyKeySchema.safeParse("abc 123");
    expect(spaced.success).toBe(false);
    if (spaced.success) return;
    expect(spaced.error.issues[0]?.message).toBe(IDEMPOTENCY_KEY_SHAPE_MESSAGE);
  });
});
