import { describe, expect, it } from "vitest";
import { compareSchemas, type TableSchemaSnapshot } from "./schema-migration-parity-diff";

function baseTable(overrides: Partial<TableSchemaSnapshot> = {}): TableSchemaSnapshot {
  return {
    name: "widgets",
    columns: [
      { name: "app_id", type: "text", notNull: true, generated: null },
      { name: "id", type: "text", notNull: true, generated: null },
      { name: "label", type: "text", notNull: false, generated: null },
    ],
    primaryKey: ["id"],
    foreignKeys: [
      {
        table: "apps",
        columns: ["app_id"],
        foreignColumns: ["id"],
        onDelete: "NO ACTION",
      },
    ],
    indexes: [
      {
        name: "widgets_app_label_idx",
        columns: ["app_id", "label"],
        unique: false,
        partial: false,
        where: null,
      },
    ],
    inlineUniqueConstraints: [],
    ...overrides,
  };
}

describe("compareSchemas", () => {
  it("reports zero drift for identical table snapshots", () => {
    const table = baseTable();
    expect(compareSchemas({ widgets: table }, { widgets: structuredClone(table) })).toEqual({
      declaredOnlyTables: [],
      appliedOnlyTables: [],
      tables: {},
    });
  });

  it("detects missing and undeclared tables in both directions", () => {
    const declared = { widgets: baseTable(), declared_only: baseTable({ name: "declared_only" }) };
    const applied = { widgets: baseTable(), applied_only: baseTable({ name: "applied_only" }) };

    expect(compareSchemas(declared, applied)).toEqual({
      declaredOnlyTables: ["declared_only"],
      appliedOnlyTables: ["applied_only"],
      tables: {},
    });
  });

  it("detects missing columns, extra columns, type, nullability, and generation mismatches", () => {
    const declared = baseTable({
      columns: [
        { name: "app_id", type: "text", notNull: true, generated: null },
        { name: "declared_col", type: "integer", notNull: true, generated: null },
        { name: "id", type: "text", notNull: true, generated: null },
        { name: "label", type: "text", notNull: true, generated: null },
      ],
    });
    const applied = baseTable({
      columns: [
        { name: "app_id", type: "integer", notNull: true, generated: null },
        { name: "applied_col", type: "text", notNull: false, generated: "virtual" },
        { name: "id", type: "text", notNull: true, generated: null },
        { name: "label", type: "text", notNull: false, generated: "stored" },
      ],
    });

    const drift = compareSchemas({ widgets: declared }, { widgets: applied });
    expect(drift.tables.widgets?.columns).toEqual({
      declaredOnly: [{ name: "declared_col", type: "integer", notNull: true, generated: null }],
      appliedOnly: [{ name: "applied_col", type: "text", notNull: false, generated: "virtual" }],
      mismatched: [
        {
          name: "app_id",
          declared: { name: "app_id", type: "text", notNull: true, generated: null },
          applied: { name: "app_id", type: "integer", notNull: true, generated: null },
        },
        {
          name: "label",
          declared: { name: "label", type: "text", notNull: true, generated: null },
          applied: { name: "label", type: "text", notNull: false, generated: "stored" },
        },
      ],
    });
  });

  it("detects primary key column membership and order mismatches", () => {
    const declared = baseTable({ primaryKey: ["app_id", "id"] });
    const applied = baseTable({ primaryKey: ["id", "app_id"] });

    const drift = compareSchemas({ widgets: declared }, { widgets: applied });
    expect(drift.tables.widgets?.primaryKey).toEqual({
      declared: ["app_id", "id"],
      applied: ["id", "app_id"],
    });
  });

  it("detects foreign key target, column, and on_delete mismatches", () => {
    const declared = baseTable({
      foreignKeys: [
        {
          table: "apps",
          columns: ["app_id"],
          foreignColumns: ["id"],
          onDelete: "CASCADE",
        },
      ],
    });
    const applied = baseTable({
      foreignKeys: [
        {
          table: "apps",
          columns: ["app_id"],
          foreignColumns: ["id"],
          onDelete: "RESTRICT",
        },
      ],
    });

    const drift = compareSchemas({ widgets: declared }, { widgets: applied });
    expect(drift.tables.widgets?.foreignKeys).toEqual({
      declaredOnly: [
        { table: "apps", columns: ["app_id"], foreignColumns: ["id"], onDelete: "CASCADE" },
      ],
      appliedOnly: [
        { table: "apps", columns: ["app_id"], foreignColumns: ["id"], onDelete: "RESTRICT" },
      ],
    });
  });

  it("detects index column order, uniqueness, partial predicate, and inline unique drift", () => {
    const declared = baseTable({
      indexes: [
        {
          name: "widgets_app_label_idx",
          columns: ["app_id", "label"],
          unique: true,
          partial: true,
          where: "label is not null",
        },
      ],
      inlineUniqueConstraints: [["label"]],
    });
    const applied = baseTable({
      indexes: [
        {
          name: "widgets_app_label_idx",
          columns: ["label", "app_id"],
          unique: false,
          partial: true,
          where: "label is null",
        },
      ],
      inlineUniqueConstraints: [],
    });

    const drift = compareSchemas({ widgets: declared }, { widgets: applied });
    expect(drift.tables.widgets?.indexes?.mismatched).toEqual([
      {
        name: "widgets_app_label_idx",
        declared: {
          name: "widgets_app_label_idx",
          columns: ["app_id", "label"],
          unique: true,
          partial: true,
          where: "label is not null",
        },
        applied: {
          name: "widgets_app_label_idx",
          columns: ["label", "app_id"],
          unique: false,
          partial: true,
          where: "label is null",
        },
      },
    ]);
    expect(drift.tables.widgets?.inlineUniqueConstraints).toEqual({
      declaredOnly: [["label"]],
    });
  });
});
