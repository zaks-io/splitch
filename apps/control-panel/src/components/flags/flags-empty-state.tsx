import type { DialogHandle } from "@splitch/ui/components/dialog";
import { EmptyState } from "@splitch/ui/state/empty-state";
import { ParityNote } from "#components/connect/parity-note";
import { CreateFlagTrigger } from "#components/flags/create-flag-dialog";
import { parityHint } from "#lib/connect/parity-hints";

export function FlagsEmptyState({ createFlag }: { createFlag: DialogHandle }) {
  return (
    <EmptyState
      action={<CreateFlagTrigger handle={createFlag} />}
      className="min-h-72"
      description="A Flag is a named toggle with Variants. Create one here, then wire it into your code with the Client Key and snippet handed to you next."
      secondaryAction={<ParityNote hint={parityHint("flags_create")} />}
      title="Create your first Flag"
    />
  );
}
