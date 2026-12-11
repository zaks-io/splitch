import type { ReactNode, SVGProps } from "react";

/** Served from public/, which `pnpm brand:assets` writes. Relative, so any base path works. */
const MARK_SRC = "brand/splitch-mark.png";

/** Intrinsic size of that file, so the glyph reserves its box before it loads. */
const MARK_WIDTH = 193;
const MARK_HEIGHT = 156;

type LogoSlotProps = SVGProps<SVGSVGElement>;

/**
 * LikeC4 renders both logo slots and shows one by viewport width, setting `display` on the element
 * that carries its data attribute. Only those attributes carry over from the SVG props the slots
 * receive, and the wordmark's own layout sits one level down so it never overrides that toggle.
 * Each slot reads as one image named "splitch", since the wordmark's divider splits its text.
 */
function Slot({ props, children }: { props: LogoSlotProps; children: ReactNode }) {
  const toggles = Object.fromEntries(
    Object.entries(props).filter(([name]) => name.startsWith("data-")),
  );
  return (
    <span {...toggles}>
      <span aria-label="splitch" className="splitch-logo" role="img">
        {children}
      </span>
    </span>
  );
}

function Mark() {
  return (
    <img
      alt=""
      className="splitch-logo__mark"
      height={MARK_HEIGHT}
      src={MARK_SRC}
      width={MARK_WIDTH}
    />
  );
}

/** The wordmark from @splitch/ui's BrandMark, in the navigation panel on wide screens. */
export function BrandLogo(props: LogoSlotProps) {
  return (
    <Slot props={props}>
      <Mark />
      split
      <span className="splitch-logo__divider" />
      ch
    </Slot>
  );
}

/** The mark alone, for narrow screens. */
export function BrandLogoIcon(props: LogoSlotProps) {
  return (
    <Slot props={props}>
      <Mark />
    </Slot>
  );
}
