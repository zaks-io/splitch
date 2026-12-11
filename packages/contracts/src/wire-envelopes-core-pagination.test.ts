import { describe, expect, it } from "vitest";
import {
  boundListRead,
  LIST_READ_LIMIT,
  PAGINATION_DEFAULT_LIMIT,
  PAGINATION_MAX_LIMIT,
  PaginationQuerySchema,
} from "./wire-envelopes-core";

describe("boundListRead", () => {
  it("observes truncation at limit+1 and never infers it from a full page", () => {
    expect(boundListRead(["a", "b"], 2)).toEqual({
      items: ["a", "b"],
      readLimit: 2,
      readTruncated: false,
      cursor: null,
    });
    expect(boundListRead(["a", "b", "c"], 2)).toEqual({
      items: ["a", "b"],
      readLimit: 2,
      readTruncated: true,
      cursor: null,
    });
  });

  it("defaults the cap to LIST_READ_LIMIT", () => {
    const scanned = Array.from({ length: LIST_READ_LIMIT + 1 }, (_, i) => i);
    const page = boundListRead(scanned);
    expect(page.readLimit).toBe(LIST_READ_LIMIT);
    expect(page.readTruncated).toBe(true);
    expect(page.items).toHaveLength(LIST_READ_LIMIT);
    expect(page.cursor).toBeNull();
  });

  it("refuses a readLimit above LIST_READ_LIMIT", () => {
    expect(() => boundListRead(["a"], LIST_READ_LIMIT + 1)).toThrow(/1\.\.200/);
  });
});

describe("PaginationQuerySchema", () => {
  it("defaults limit to 50 and cursor to null when omitted", () => {
    const q = PaginationQuerySchema.parse({});
    expect(q.limit).toBe(PAGINATION_DEFAULT_LIMIT);
    expect(q.cursor).toBeNull();
  });

  it("accepts the cap limit of 500", () => {
    const q = PaginationQuerySchema.parse({ limit: PAGINATION_MAX_LIMIT });
    expect(q.limit).toBe(500);
  });

  it("coerces a URL query-string limit", () => {
    const q = PaginationQuerySchema.parse({ limit: "50" });
    expect(q.limit).toBe(50);
  });

  it("rejects limit > 500 at the schema level (fail loud, not clamped)", () => {
    expect(PaginationQuerySchema.safeParse({ limit: 501 }).success).toBe(false);
  });

  it("rejects limit < 1", () => {
    expect(PaginationQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it("rejects a non-integer limit", () => {
    expect(PaginationQuerySchema.safeParse({ limit: 12.5 }).success).toBe(false);
  });
});
