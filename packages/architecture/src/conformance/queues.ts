import { type ModelElement, type ModelSnapshot, metadataValue, within } from "../model";
import { containerOf } from "./bindings";
import type { DeployedWorker, QueueConsumer } from "./wrangler";

function queueElement(model: ModelSnapshot, queue: string): ModelElement | undefined {
  return model.elements.find((element) => metadataValue(element.metadata, "queue") === queue);
}

function deadLetterProblems(
  consumer: QueueConsumer,
  queue: ModelElement,
  model: ModelSnapshot,
): string[] {
  if (consumer.deadLetterQueue === null) return [];
  const deadLetter = queueElement(model, consumer.deadLetterQueue);
  if (deadLetter === undefined) {
    return [
      `dead-letters to ${consumer.deadLetterQueue}, which no element names in metadata queue`,
    ];
  }
  const linked = model.relationships.some(
    (relationship) => relationship.source === queue.fqn && relationship.target === deadLetter.fqn,
  );
  return linked
    ? []
    : [`no relationship from ${queue.fqn} to its dead-letter queue ${deadLetter.fqn}`];
}

function oneConsumerProblems(
  consumer: QueueConsumer,
  scope: string,
  model: ModelSnapshot,
): string[] {
  const queue = queueElement(model, consumer.queue);
  if (queue === undefined) {
    return [`consumes ${consumer.queue}, which no element names in metadata queue`];
  }
  const delivered = model.relationships.some(
    (relationship) =>
      relationship.source === queue.fqn &&
      relationship.kind === "delivers" &&
      within(relationship.target, scope),
  );
  const delivery = delivered
    ? []
    : [
        `consumes ${consumer.queue}, but no delivers relationship runs from ${queue.fqn} into ${scope}`,
      ];
  return [...delivery, ...deadLetterProblems(consumer, queue, model)];
}

/** Each consumed queue delivers into the Worker, and nothing else claims to. */
export function consumerProblems(worker: DeployedWorker, model: ModelSnapshot): string[] {
  const scope = containerOf(worker);
  const consumed = new Set(worker.queueConsumers.map((consumer) => consumer.queue));
  const consumedBy = (source: string) => {
    const element = model.elements.find((candidate) => candidate.fqn === source);
    const queue = element === undefined ? null : metadataValue(element.metadata, "queue");
    return queue !== null && consumed.has(queue);
  };
  const strays = model.relationships
    .filter(
      (relationship) =>
        relationship.kind === "delivers" &&
        within(relationship.target, scope) &&
        !consumedBy(relationship.source),
    )
    .map(
      (relationship) =>
        `${relationship.source} delivers into ${relationship.target}, but production consumes no such queue`,
    );
  return [
    ...worker.queueConsumers.flatMap((consumer) => oneConsumerProblems(consumer, scope, model)),
    ...strays,
  ];
}

/** Every modeled queue is still produced to, consumed, or dead-lettered into by some Worker. */
export function staleQueueProblems(
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
): string[] {
  const used = new Set(
    workers.flatMap((worker) => [
      ...worker.bindings.flatMap((binding) => (binding.kind === "queue" ? [binding.queue] : [])),
      ...worker.queueConsumers.flatMap((consumer) =>
        consumer.deadLetterQueue === null
          ? [consumer.queue]
          : [consumer.queue, consumer.deadLetterQueue],
      ),
    ]),
  );
  return model.elements.flatMap((element) => {
    const queue = metadataValue(element.metadata, "queue");
    return queue === null || used.has(queue)
      ? []
      : [`${element.fqn} models queue ${queue}, which no Worker uses`];
  });
}

/**
 * A relationship from one queue to another is a dead-letter route. It must match a production
 * consumer's `dead_letter_queue`, or the model promises automatic recovery that no longer happens.
 * Queues are found by element kind, so one missing its production name is reported, not skipped.
 */
export function staleDeadLetterProblems(
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
): string[] {
  const routes = new Set(
    workers.flatMap((worker) =>
      worker.queueConsumers.flatMap(({ queue, deadLetterQueue }) =>
        deadLetterQueue === null ? [] : [`${queue} -> ${deadLetterQueue}`],
      ),
    ),
  );
  const queues = new Map(
    model.elements
      .filter(({ kind }) => kind === "queue")
      .map((element) => [element.fqn, metadataValue(element.metadata, "queue")]),
  );
  const unnamed = [...queues]
    .filter(([, queue]) => queue === null)
    .map(([fqn]) => `${fqn} is a queue with no metadata queue naming its production queue`);
  const stale = model.relationships.flatMap(({ source, target }) => {
    if (!queues.has(source) || !queues.has(target)) return [];
    const [from, to] = [queues.get(source), queues.get(target)];
    if (from && to && routes.has(`${from} -> ${to}`)) return [];
    return [`${source} -> ${target} draws a dead-letter route production does not configure`];
  });
  return [...unnamed, ...stale];
}
