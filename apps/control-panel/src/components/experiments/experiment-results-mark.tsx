import { CheckIcon, MinusIcon, XIcon } from "lucide-react";

const ICONS = { pass: CheckIcon, fail: XIcon, not_applicable: MinusIcon };

/**
 * Pass, fail and not-applicable marks, sized to the text beside them. The negative margin trims
 * the icon's blank edges, so a mark takes the width of one monospace character and lines up with text.
 */
export function ResultMark({
  status,
  label,
}: {
  status: keyof typeof ICONS;
  /** Leave out when the text beside the mark already says the same thing. */
  label?: string;
}) {
  const Icon = ICONS[status];
  return (
    <Icon
      className="-mx-[0.2em] block size-[1em] shrink-0"
      {...(label ? { "aria-label": label, role: "img" } : { "aria-hidden": true })}
    />
  );
}
