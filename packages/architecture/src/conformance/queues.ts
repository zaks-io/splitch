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
