import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FlagsTable } from "#components/flags/flags-table";
import type { FlagsPageItem } from "#lib/flags/flags-page-data";

const submit = vi.fn();
let switchProps: Array<{ checked: boolean; onCheckedChange(next: boolean): void }> = [];

vi.mock("#lib/flags/use-flag-editing", () => ({
  useFlagEditing: () => ({
    state: { phase: "idle" },
    busy: false,
    submit,
    confirm: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@splitch/ui/components/switch", () => ({
  Switch: (props: {
    "aria-label": string;
    checked: boolean;
    onCheckedChange(next: boolean): void;
  }) => {
    switchProps.push(props);
    return (
      <button
        aria-checked={props.checked}
        aria-label={props["aria-label"]}
        data-kill-switch-input="true"
        role="switch"
        type="button"
      />
    );
  },
}));

describe("Flags page", () => {
  beforeEach(() => {
    submit.mockReset();
    switchProps = [];
  });

  it("renders checked and unchecked inline switches with Environment-specific labels", () => {
    const html = renderTable([
      configuredItem("enabled-flag", true),
      configuredItem("off-flag", false),
    ]);

    expect(html).toContain('aria-label="serving enabled-flag in dev"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-label="serving off-flag in dev"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("25% rollout");
    expect(html).toContain("2 of 2");
    expect(html).toContain('href="/acme-labs/checkout-api/dev/flags/enabled-flag"');

    switchProps[0]?.onCheckedChange(false);
    expect(submit).toHaveBeenCalledWith({
      kind: "config",
      summary: "Turn this Flag off immediately",
      patch: { enabled: false },
    });
  });

  it("renders Not configured and no switch when the Configuration is absent", () => {
    const item = configuredItem("new-flag", false);
    item.configuration = null;
    const html = renderTable([item]);

    expect(html).toContain('data-flag-enabled="unconfigured"');
    expect(html).toContain("Not configured");
    expect(html).not.toContain("data-kill-switch-input");
  });
});

function configuredItem(key: string, enabled: boolean): FlagsPageItem {
  return {
    definition: {
      id: `flag_${key}`,
      key,
      variantCount: 2,
      variantLabels: { var_disabled: "disabled", var_enabled: "enabled" },
    },
    configuration: {
      enabled,
      availableVariantCount: 2,
      availableVariantNames: ["disabled", "enabled"],
      rolloutPercentages: [25],
      controllingExperiment: null,
    },
  };
}

function renderTable(items: FlagsPageItem[]): string {
  return renderToStaticMarkup(
    <FlagsTable
      appId="app_checkout"
      env="dev"
      environmentId="env_dev"
      items={items}
      scopeHref="/acme-labs/checkout-api/dev"
    />,
  );
}
