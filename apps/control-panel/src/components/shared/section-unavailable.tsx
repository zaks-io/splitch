import { Button } from "@splitch/ui/components/button";
import { AccessDeniedPage } from "@splitch/ui/state/access-denied-page";
import { NotFoundPage } from "@splitch/ui/state/not-found-page";
import { SectionErrorPage } from "@splitch/ui/state/section-error-page";
import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { PanelPageBody } from "#components/shell/panel-page-body";
import { SectionLoaderError } from "#lib/shared/loader-context";

const destinations = {
  Home: "/",
  Organization: "/$orgSlug",
  App: "/$orgSlug/$appSlug",
  Flags: "/$orgSlug/$appSlug/$env/flags",
  Experiments: "/$orgSlug/$appSlug/$env/experiments",
  Settings: "/$orgSlug/$appSlug/$env/settings",
} as const;

type Destination = keyof typeof destinations;

export function SectionBackLink({ to }: { to: Destination }) {
  return (
    <Button
      nativeButton={false}
      role="link"
      render={<Link activeOptions={{ exact: true }} to={destinations[to]} preload={false} />}
      variant="outline"
    >
      {to}
    </Button>
  );
}

export function SectionUnavailable({
  bare = false,
  error,
  backTo,
  title,
}: {
  bare?: boolean;
  error: unknown;
  backTo: Destination;
  title: string;
}) {
  const router = useRouter();
  const queryBoundary = useQueryErrorResetBoundary();
  function retry() {
    queryBoundary.reset();
    void router.invalidate();
  }

  const failure = error instanceof SectionLoaderError ? error : undefined;
  // ADR-0047: a Run can exist before its Results snapshot is available.
  const delayedSnapshot = failure?.code === "RUN_NOT_FOUND";
  const back = <SectionBackLink to={backTo} />;
  const page =
    failure?.expectedStatus === 403 ? (
      <AccessDeniedPage action={back} />
    ) : failure?.expectedStatus === 404 && !delayedSnapshot ? (
      <NotFoundPage action={back} />
    ) : (
      <SectionErrorPage action={<Button onClick={retry}>Retry</Button>} title={title} />
    );
  return bare ? page : <PanelPageBody>{page}</PanelPageBody>;
}
