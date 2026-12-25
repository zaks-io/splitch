import { Badge } from "@splitch/ui/components/badge";
import { Link, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import type { ActiveSidebarApp } from "#components/shell/panel-sidebar-app-block";
import {
  panelSidebarActiveLinkClassName,
  panelSidebarLinkClassName,
} from "#components/shell/panel-sidebar-link-styles";
import { visibleAppSections } from "#lib/shell/app-shell-navigation";

export function PanelSidebarSections({
  app,
  orgSlug,
  sectionEnv,
}: {
  app: ActiveSidebarApp;
  orgSlug: string;
  sectionEnv: string;
}) {
  const nav = useRef<HTMLElement>(null);
  const router = useRouter();
  useEffect(() => {
    function revealActiveSection() {
      const row = nav.current;
      const active = row?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!row || !active || row.scrollWidth <= row.clientWidth) return;
      // Reveal deep links and Back destinations without moving the document vertically.
      const bounds = row.getBoundingClientRect();
      const link = active.getBoundingClientRect();
      if (link.left < bounds.left || link.right > bounds.right) {
        row.scrollLeft += link.left - bounds.left - 12;
      }
    }
    revealActiveSection();
    return router.subscribe("onRendered", revealActiveSection);
  }, [router]);
  return (
    <nav
      ref={nav}
      aria-label="App sections"
      className="flex gap-1 px-3 pt-4 max-md:overflow-x-auto max-md:pb-1 md:grid md:grid-cols-1"
    >
      {visibleAppSections.map((section) => {
        const allEnvironmentsFlags =
          app.env === undefined && section.to === "/$orgSlug/$appSlug/$env/flags";
        return (
          // Each destination has an authenticated Worker loader. Preloading as
          // the pointer crosses the sidebar makes those loaders compete with the click target.
          <Link
            activeOptions={{
              exact: allEnvironmentsFlags || section.to === "/$orgSlug/$appSlug/$env",
            }}
            activeProps={{ className: panelSidebarActiveLinkClassName }}
            className={`${panelSidebarLinkClassName} max-md:shrink-0 max-md:gap-1`}
            key={section.label}
            params={{ appSlug: app.appSlug, env: sectionEnv, orgSlug }}
            preload={false}
            to={allEnvironmentsFlags ? "/$orgSlug/$appSlug" : section.to}
          >
            <span>{section.label}</span>
            {"scope" in section ? (
              <Badge className="shrink-0 px-1.5 text-[9px] sm:text-[10px]" variant="outline">
                {section.scope}
              </Badge>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
