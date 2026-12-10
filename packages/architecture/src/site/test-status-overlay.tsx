import { useEffect, useMemo, useState } from "react";
import { CompoundElementNode, DeploymentNode, ElementNode, type NodeRenderers } from "likec4/react";
import type { NodeHealth, NodeTestStatus, TestStatusSnapshot } from "../test-status-types";

export interface TestStatusBadge {
  status: NodeTestStatus;
  label: string;
  title: string;
}

function pluralFiles(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

function formatTooltip(health: NodeHealth): string {
  const { counts } = health;
  switch (health.status) {
    case "untested":
      return `${health.title}: no mapped unit or integration tests`;
    case "passing": {
      const suffix = health.lastRunAt ? ` (last run ${health.lastRunAt})` : "";
      return `${health.title}: ${counts.testsPassed} passed across ${pluralFiles(counts.filesPassing)}${suffix}`;
    }
    case "failing": {
      const first = health.failingCases[0];
      const detail = first ? ` — ${first.name}: ${first.message}` : "";
      return `${health.title}: ${counts.testsFailed} failed, ${counts.testsPassed} passed${detail}`;
    }
    case "stale": {
      const reason = health.staleReasons[0];
      const detail = reason ? ` — ${reason}` : "";
      return `${health.title}: ${counts.filesStale}/${pluralFiles(counts.filesTotal)} stale${detail}`;
    }
  }
}

export function badgeForHealth(health: NodeHealth): TestStatusBadge {
  const { counts } = health;
  if (health.status === "passing") {
    const count = counts.testsPassed > 0 ? String(counts.testsPassed) : `${counts.filesPassing}f`;
    return { status: "passing", label: `✓ ${count}`, title: formatTooltip(health) };
  }
  if (health.status === "failing") {
    return {
      status: "failing",
      label: `✕ ${counts.testsFailed}`,
      title: formatTooltip(health),
    };
  }
  if (health.status === "stale") {
    return { status: "stale", label: "↻ stale", title: formatTooltip(health) };
  }
  return { status: "untested", label: "○ 0", title: formatTooltip(health) };
}

let cachedSnapshotPromise: Promise<TestStatusSnapshot | null> | null = null;

function fetchTestStatusSnapshot(): Promise<TestStatusSnapshot | null> {
  if (typeof window === "undefined" || typeof fetch !== "function") {
    return Promise.resolve(null);
  }
  if (!cachedSnapshotPromise) {
    cachedSnapshotPromise = fetch("./test-status.json", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        const parsed = (await response.json()) as Partial<TestStatusSnapshot>;
        return parsed.version === 1 && parsed.nodes ? (parsed as TestStatusSnapshot) : null;
      })
      .catch(() => null);
  }
  return cachedSnapshotPromise;
}

function useTestStatusNodes(): Readonly<Record<string, NodeHealth>> | null {
  const [nodes, setNodes] = useState<Readonly<Record<string, NodeHealth>> | null>(null);
  useEffect(() => {
    let active = true;
    void fetchTestStatusSnapshot().then((snapshot) => {
      if (active && snapshot) setNodes(snapshot.nodes);
    });
    return () => {
      active = false;
    };
  }, []);
  return nodes;
}

function StatusBadgePill({ health }: { health: NodeHealth | undefined }) {
  if (!health) return null;
  const badge = badgeForHealth(health);
  return (
    <span
      className={`splitch-test-badge splitch-test-badge--${badge.status}`}
      data-test-status={badge.status}
      title={badge.title}
    >
      {badge.label}
    </span>
  );
}

export function useTestStatusRenderNodes(
  baseRenderNodes: NodeRenderers | undefined,
): NodeRenderers | undefined {
  const statusNodes = useTestStatusNodes();
  return useMemo(() => {
    if (!statusNodes) return baseRenderNodes;
    const BaseElement = baseRenderNodes?.element ?? ElementNode;
    const BaseCompound = baseRenderNodes?.compoundElement ?? CompoundElementNode;
    const BaseDeployment = baseRenderNodes?.deployment ?? DeploymentNode;
    return {
      ...baseRenderNodes,
      element: (props) => (
        <>
          <BaseElement {...props} />
          <StatusBadgePill health={statusNodes[String(props.data.modelFqn)]} />
        </>
      ),
      compoundElement: (props) => (
        <>
          <BaseCompound {...props} />
          <StatusBadgePill health={statusNodes[String(props.data.modelFqn)]} />
        </>
      ),
      deployment: (props) => {
        const modelFqn = props.data.modelFqn;
        return (
          <>
            <BaseDeployment {...props} />
            <StatusBadgePill health={modelFqn ? statusNodes[String(modelFqn)] : undefined} />
          </>
        );
      },
    };
  }, [baseRenderNodes, statusNodes]);
}
