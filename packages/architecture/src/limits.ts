import { LikeC4 } from "likec4";
import { containerOf } from "./conformance/bindings";
import type { Binding, DeployedWorker, QueueConsumer } from "./conformance/wrangler";
import { type ModelSnapshot, metadataValue, within } from "./model";
import { architectureDir } from "./workspace";

const LIMIT_VIEW_IDS = [
  "cloudflare-limits",
  "evaluation-limits",
  "event-ingest-limits",
  "control-plane-limits",
  "tinybird-and-external-limits",
] as const;

type LimitViewId = (typeof LIMIT_VIEW_IDS)[number];

interface LimitViewNode {
  readonly id: string;
  readonly description: string;
  readonly navigateTo: string | null;
}

interface LimitViewEdge {
  readonly source: string;
  readonly target: string;
  readonly label: string;
}

interface LimitViewSnapshot {
  readonly id: string;
  readonly description: string;
  readonly nodes: readonly LimitViewNode[];
  readonly edges: readonly LimitViewEdge[];
}

export interface LimitsSnapshot {
  readonly indexDescription: string;
  readonly views: ReadonlyMap<string, LimitViewSnapshot>;
}

type RateLimiterBinding = Extract<Binding, { kind: "rateLimiter" }>;

/** Views and the consumer Workers whose production queue consumer settings each view must label. */
const QUEUE_CONSUMER_LIMIT_VIEWS: readonly (readonly [
  LimitViewId,
  readonly DeployedWorker["worker"][],
])[] = [
  ["cloudflare-limits", ["event-ingest-api", "control-plane-api"]],
  ["event-ingest-limits", ["event-ingest-api"]],
  ["control-plane-limits", ["control-plane-api"]],
];

export async function loadLimitsSnapshot(directory = architectureDir): Promise<LimitsSnapshot> {
  const workspace = await LikeC4.fromWorkspace(directory, {
    throwIfInvalid: true,
    logger: false,
  });
  const model = await workspace.computedModel();
  const views = new Map<string, LimitViewSnapshot>();
  for (const id of LIMIT_VIEW_IDS) {
    const view = model.view(id);
    views.set(id, {
      id,
      description: view.description.md ?? view.description.text ?? "",
      nodes: [...view.nodes()].map((node) => ({
        id: node.id,
        description: node.description.text ?? "",
        navigateTo: node.$node.navigateTo ?? null,
      })),
      edges: [...view.edges()].map((edge) => ({
        source: edge.source.id,
        target: edge.target.id,
        label: edge.label ?? "",
      })),
    });
  }
  return {
    indexDescription:
      model.view("index").description.md ?? model.view("index").description.text ?? "",
    views,
  };
}

function workerRateLimiters(worker: DeployedWorker): RateLimiterBinding[] {
  return worker.bindings.filter(
    (binding): binding is RateLimiterBinding => binding.kind === "rateLimiter",
  );
}

function rateLimiterProblem(
  worker: DeployedWorker,
  binding: RateLimiterBinding,
  model: ModelSnapshot,
): string[] {
  const scope = containerOf(worker);
  const element = model.elements.find(
    (candidate) =>
      candidate.kind === "rateLimiter" &&
      within(candidate.fqn, scope) &&
      metadataValue(candidate.metadata, "binding") === binding.name,
  );
  if (element === undefined) {
    return [`${worker.worker}: rate limiter ${binding.name} has no modeled rateLimiter element`];
  }
  const limit = metadataValue(element.metadata, "limit");
  const period = metadataValue(element.metadata, "period");
  if (limit === String(binding.limit) && period === String(binding.period)) return [];
  return [
    `${element.fqn}: metadata has limit=${limit ?? "missing"} period=${period ?? "missing"}, ` +
      `production has ${binding.limit} per ${binding.period}s`,
  ];
}

/** Every production rate-limit binding matches its modeled element's limit and period metadata. */
export function rateLimiterLimitProblems(
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
): string[] {
  return workers.flatMap((worker) =>
    workerRateLimiters(worker).flatMap((binding) => rateLimiterProblem(worker, binding, model)),
  );
}

function overviewBindingProblem(
  scope: string,
  node: LimitViewNode | undefined,
  binding: RateLimiterBinding,
  overviewId: string,
): string[] {
  if (node === undefined) {
    return [`${overviewId}: missing Worker node ${scope} for ${binding.name}`];
  }
  const pattern = new RegExp(
    `\\b${binding.name}\\b[^.]*\\b${binding.limit}\\b[^.;,]*\\bper ${binding.period} seconds\\b`,
  );
  return pattern.test(node.description)
    ? []
    : [
        `${overviewId}: ${scope} summary must state ${binding.name} (${binding.limit} per ${binding.period} seconds)`,
      ];
}

/** The overview repeats each production rate limiter's name, limit, and period in its Worker summary. */
export function overviewRateLimitProblems(
  workers: readonly DeployedWorker[],
  overview: LimitViewSnapshot,
): string[] {
  return workers.flatMap((worker) => {
    const scope = containerOf(worker);
    const node = overview.nodes.find((candidate) => candidate.id === scope);
    return workerRateLimiters(worker).flatMap((binding) =>
      overviewBindingProblem(scope, node, binding, overview.id),
    );
  });
}

/** Format the canonical label fragment expected for one Wrangler queue consumer. */
function expectedQueueConsumerLabel(consumer: QueueConsumer): string {
  const parts: string[] = [];
  if (consumer.maxBatchSize !== undefined) parts.push(`batches of ${consumer.maxBatchSize}`);
  if (consumer.maxBatchTimeout !== undefined) parts.push(`${consumer.maxBatchTimeout} s wait`);
  if (consumer.maxConcurrency !== undefined) {
    const unit = consumer.maxConcurrency === 1 ? "concurrent consumer" : "concurrent consumers";
    parts.push(`${consumer.maxConcurrency} ${unit} of 250`);
  }
  if (consumer.maxRetries !== undefined) parts.push(`${consumer.maxRetries} retries`);
  if (consumer.maxConcurrency === undefined) parts.push("auto-scaled concurrency");
  return parts.join(", ");
}

function queueFqnMap(model: ModelSnapshot): Map<string, string> {
  return new Map(
    model.elements
      .filter((element) => element.kind === "queue")
      .flatMap((element) => {
        const name = metadataValue(element.metadata, "queue");
        return name === null ? [] : [[name, element.fqn] as const];
      }),
  );
}

function consumerEdgeProblem(
  view: LimitViewSnapshot,
  scope: string,
  consumer: QueueConsumer,
  queueFqns: ReadonlyMap<string, string>,
): string[] {
  const queueFqn = queueFqns.get(consumer.queue);
  if (queueFqn === undefined) {
    return [`${view.id}: queue ${consumer.queue} has no modeled queue element`];
  }
  const edge = view.edges.find(
    (candidate) => candidate.source === queueFqn && within(candidate.target, scope),
  );
  const expected = expectedQueueConsumerLabel(consumer);
  if (edge === undefined) return [`${view.id}: missing consumer edge ${queueFqn} -> ${scope}`];
  return edge.label === expected
    ? []
    : [
        `${view.id}: ${queueFqn} -> ${edge.target} says "${edge.label}", production Wrangler has "${expected}"`,
      ];
}

function viewConsumerProblems(
  viewId: LimitViewId,
  consumerWorkers: readonly DeployedWorker["worker"][],
  workers: readonly DeployedWorker[],
  queueFqns: ReadonlyMap<string, string>,
  views: ReadonlyMap<string, LimitViewSnapshot>,
): string[] {
  const view = views.get(viewId);
  if (view === undefined) return [`missing limits view ${viewId}`];
  return consumerWorkers.flatMap((workerName) => {
    const worker = workers.find((candidate) => candidate.worker === workerName);
    if (worker === undefined) return [`${viewId}: unknown Worker ${workerName}`];
    const scope = containerOf(worker);
    return worker.queueConsumers.flatMap((consumer) =>
      consumerEdgeProblem(view, scope, consumer, queueFqns),
    );
  });
}

/** Every queue consumer edge in a limits view states its exact production Wrangler settings. */
export function queueConsumerLimitProblems(
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
  views: ReadonlyMap<string, LimitViewSnapshot>,
): string[] {
  const queueFqns = queueFqnMap(model);
  return QUEUE_CONSUMER_LIMIT_VIEWS.flatMap(([viewId, consumerWorkers]) =>
    viewConsumerProblems(viewId, consumerWorkers, workers, queueFqns, views),
  );
}

const VIEW_LINK = /\[\[view:([a-z0-9-]+)(?:\|[^\]]+)?\]\]/g;

function linkedViews(markdown: string): string[] {
  return [...markdown.matchAll(VIEW_LINK)].flatMap((match) => (match[1] ? [match[1]] : []));
}

function reachableLimitViews(snapshot: LimitsSnapshot): Set<string> {
  const reachable = new Set<string>(linkedViews(snapshot.indexDescription));
  const queue = [...reachable];
  while (queue.length > 0) {
    const current = queue.shift();
    const view = current === undefined ? undefined : snapshot.views.get(current);
    if (view === undefined) continue;
    const targets = [
      ...linkedViews(view.description),
      ...view.nodes.flatMap((node) => (node.navigateTo ? [node.navigateTo] : [])),
    ];
    for (const target of targets) {
      if (reachable.has(target)) continue;
      reachable.add(target);
      queue.push(target);
    }
  }
  return reachable;
}

function viewLabelProblems(view: LimitViewSnapshot): string[] {
  return view.edges
    .filter((edge) => edge.label.trim() === "" || edge.label === "[...]")
    .map((edge) => `${view.id}: ${edge.source} -> ${edge.target} has unlabeled or collapsed edge`);
}

function unshownBottlenecks(model: ModelSnapshot, shown: ReadonlySet<string>): string[] {
  return model.elements
    .filter((element) => element.tags?.includes("bottleneck") && !shown.has(element.fqn))
    .map((element) => `${element.fqn}: tagged #bottleneck but appears in no limits view`);
}

/**
 * Checks that every limits view is reachable from System context, has no collapsed/unlabeled
 * edges, and that every #bottleneck element appears in at least one limits view.
 */
export function limitsReachabilityAndCoverageProblems(
  model: ModelSnapshot,
  snapshot: LimitsSnapshot,
): string[] {
  const reachable = reachableLimitViews(snapshot);
  const shown = new Set<string>();
  const viewProblems = LIMIT_VIEW_IDS.flatMap((id) => {
    const missing = reachable.has(id) ? [] : [`${id}: not reachable from view index`];
    const view = snapshot.views.get(id);
    if (view === undefined) return [...missing, `${id}: view is missing`];
    for (const node of view.nodes) shown.add(node.id);
    return [...missing, ...viewLabelProblems(view)];
  });
  return [...viewProblems, ...unshownBottlenecks(model, shown)];
}
