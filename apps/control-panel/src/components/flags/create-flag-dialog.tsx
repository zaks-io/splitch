import { Button } from "@splitch/ui/components/button";
import {
  createDialogHandle,
  Dialog,
  DialogContent,
  type DialogHandle,
  DialogTrigger,
} from "@splitch/ui/components/dialog";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { CreateFlagForm } from "#components/flags/create-flag-form";
import { CreateFlagSuccess } from "#components/flags/create-flag-success";
import type { CreatedFlagHandoff } from "#lib/flags/control-plane-flag-functions";

/**
 * Pages render the dialog beside their content, not around it, and reach it
 * through detached triggers. Wrapping the page would make every dialog inside
 * it (the per-row Approval gate) a nested Base UI dialog, which drops its
 * backdrop, and rendering the dialog inside the empty state would unmount it
 * when a live update fills the list.
 * https://base-ui.com/react/components/dialog#detached-triggers
 */
export function useCreateFlagHandle(): DialogHandle {
  const [handle] = useState(createDialogHandle);
  return handle;
}

export function CreateFlagDialog({
  appId,
  environmentId,
  handle,
  onClosedAfterCreate,
  onOpenChange,
  open: controlledOpen,
  settingsHref,
}: {
  appId: string;
  environmentId: string;
  settingsHref: string;
  handle?: DialogHandle;
  onClosedAfterCreate?: (key: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const router = useRouter();
  const [internalOpen, setInternalOpen] = useState(false);
  const [createdFlag, setCreatedFlag] = useState<CreatedFlagHandoff>();
  const isControlled = controlledOpen !== undefined;
  if (isControlled && !onOpenChange) {
    throw new Error("Controlled CreateFlagDialog requires onOpenChange");
  }
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;

  async function changeOpen(nextOpen: boolean) {
    if (isControlled) onOpenChange?.(nextOpen);
    else {
      setInternalOpen(nextOpen);
      onOpenChange?.(nextOpen);
    }
    if (nextOpen || !createdFlag) return;

    const key = createdFlag.key;
    try {
      await router.invalidate();
      onClosedAfterCreate?.(key);
    } finally {
      setCreatedFlag(undefined);
    }
  }

  return (
    <Dialog handle={handle} onOpenChange={(nextOpen) => void changeOpen(nextOpen)} open={open}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        {createdFlag ? (
          <CreateFlagSuccess
            appId={appId}
            environmentId={environmentId}
            flag={createdFlag}
            settingsHref={settingsHref}
          />
        ) : (
          <CreateFlagForm appId={appId} environmentId={environmentId} onCreated={setCreatedFlag} />
        )}
      </DialogContent>
    </Dialog>
  );
}

export function CreateFlagTrigger({ handle }: { handle: DialogHandle }) {
  return (
    <DialogTrigger handle={handle} render={<Button />}>
      Create Flag
    </DialogTrigger>
  );
}
