import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { requiredPositionalSpecs } from "./command-positionals.js";
import { CLI_COMMANDS, META_COMMANDS } from "./command-registry.js";
import { EXIT_USAGE } from "./exit-codes.js";
import { renderCommandHelp, renderMetaHelp } from "./help.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("published CLI help", () => {
  it("documents every displayed flag with its type and default and gives one example", () => {
    const helpTexts = [
      ...META_COMMANDS.map(renderMetaHelp),
      ...CLI_COMMANDS.map(renderCommandHelp),
    ];

    for (const help of helpTexts) {
      expect(help.match(/^Example:$/gm)).toHaveLength(1);
      const flagLines = help.split("\n").filter((line) => line.startsWith("  -"));
      expect(flagLines.length).toBeGreaterThan(0);
      for (const line of flagLines) {
        expect(line).toMatch(/\[type: .+; default: .+\]/);
      }
    }
  });

  it("documents Organization selectors consistently as --org", () => {
    const organizationCommands = CLI_COMMANDS.filter((command) =>
      requiredPositionalSpecs(command).some((spec) => spec.param === "orgId"),
    );

    expect(organizationCommands.some((command) => command.path[0] !== "apps")).toBe(true);
    for (const command of organizationCommands) {
      const help = renderCommandHelp(command);
      expect(help).toMatch(
        /^ {2}--org <organization>\s+\[type: string; default: none\] Organization ID\.$/m,
      );
      const usageAndExample = help.split("\n").filter((line) => line.startsWith("  splitch "));
      expect(usageAndExample).toHaveLength(2);
      expect(usageAndExample.every((line) => line.includes("--org <organization>"))).toBe(true);
      expect(usageAndExample.every((line) => !line.includes("<org-id>"))).toBe(true);
    }
  });

  it.each([["--help"], ["-h"], ["flags", "verify", "--help"]])(
    "prints help to stdout and exits successfully for %j",
    async (...args: string[]) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(runCli(args)).resolves.toBe(0);
      expect(log).toHaveBeenCalledOnce();
      expect(error).not.toHaveBeenCalled();
    },
  );

  it("returns identical stderr for unmatched --help and -h command paths", async () => {
    const longHelpStderr = await unmatchedHelpStderr("--help");
    const shortHelpStderr = await unmatchedHelpStderr("-h");

    expect(longHelpStderr).toBe(shortHelpStderr);
    expect(longHelpStderr).toContain("CLI_USAGE_INVALID: Cause: Unknown command");
    expect(longHelpStderr).not.toContain("requires a value");
  });
});

async function unmatchedHelpStderr(helpFlag: "--help" | "-h"): Promise<string> {
  const stderr: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => {});

  await expect(runCli(["flags", "bogus", helpFlag])).resolves.toBe(EXIT_USAGE);
  vi.restoreAllMocks();
  return stderr.join("\n");
}
