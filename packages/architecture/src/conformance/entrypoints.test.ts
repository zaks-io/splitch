import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeEntrypoints } from "./entrypoints";

const modules: Record<string, string> = {
  "reports.ts": `
    import { WorkerEntrypoint } from "cloudflare:workers";
    export class Reports extends WorkerEntrypoint {
      async summary() {}
      private async cache() {}
    }
    export class Ledger {}
  `,
  "audit.ts": `
    import { WorkerEntrypoint } from "cloudflare:workers";
    export class Audit extends WorkerEntrypoint {
      async trail() {}
    }
  `,
  "imported.ts": `
    import { Ledger, Reports } from "./reports";
    export { Ledger, Reports };
    export default { fetch() {} };
  `,
  "renamed.ts": `
    export { Reports as ReportsEntry } from "./reports";
    export * from "./audit";
    export default { fetch() {} };
  `,
  "missing.ts": `
    export { Lost } from "./nowhere";
    export default { fetch() {} };
  `,
  "type-only.ts": `
    import type { Audit } from "./audit";
    export type { Reports } from "./reports";
    export { Audit };
    export default { fetch() {} };
  `,
  "default-class.ts": `
    import { WorkerEntrypoint } from "cloudflare:workers";
    export default class extends WorkerEntrypoint {
      async fetch() {}
      async stats() {}
    }
  `,
  "aliased-base.ts": `
    import { WorkerEntrypoint as Base } from "cloudflare:workers";
    class Shared extends Base {
      async report() {}
      async balance() {}
      private async audit() {}
    }
    export class Ledger extends Shared {
      async balance() {}
    }
    export class Direct extends Base {
      async ping() {}
    }
    export default { fetch() {} };
  `,
  "barrel.ts": `
    export * from "./nowhere";
  `,
  "nested-missing.ts": `
    export * from "./barrel";
    export default { fetch() {} };
  `,
};

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "splitch-entrypoints-"));
  for (const [name, text] of Object.entries(modules)) writeFileSync(join(dir, name), text);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function read(name: string) {
  return codeEntrypoints(new Map([[name, join(dir, name)]])).get(name);
}

describe("Worker code entrypoints", () => {
  it("reads an entrypoint class imported from another module and exported by name", () => {
    expect(read("imported.ts")).toEqual([
      { name: "default", methods: [] },
      { name: "Reports", methods: ["summary"] },
    ]);
  });

  it("reads renamed and wildcard re-exports under their exported names", () => {
    expect(read("renamed.ts")).toEqual([
      { name: "Audit", methods: ["trail"] },
      { name: "default", methods: [] },
      { name: "ReportsEntry", methods: ["summary"] },
    ]);
  });

  it("fails loudly on a re-export it cannot resolve", () => {
    expect(() => read("missing.ts")).toThrow(/missing\.ts re-exports "\.\/nowhere"/);
  });

  it("fails loudly on an unresolved re-export inside a barrel", () => {
    expect(() => read("nested-missing.ts")).toThrow(/barrel\.ts re-exports "\.\/nowhere"/);
  });

  it("ignores type-only exports, which production cannot bind", () => {
    expect(read("type-only.ts")).toEqual([{ name: "default", methods: [] }]);
  });

  it("reads the RPC methods of a default entrypoint class", () => {
    expect(read("default-class.ts")).toEqual([{ name: "default", methods: ["stats"] }]);
  });

  it("follows a renamed base import and lists methods an intermediate base class declares", () => {
    expect(read("aliased-base.ts")).toEqual([
      { name: "default", methods: [] },
      { name: "Direct", methods: ["ping"] },
      { name: "Ledger", methods: ["balance", "report"] },
    ]);
  });
});
