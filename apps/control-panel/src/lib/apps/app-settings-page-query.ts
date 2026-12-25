import type { QueryClient } from "@tanstack/react-query";
import { loadAppSettingsPage } from "#lib/apps/app-settings-page-functions";
import { SectionLoaderError } from "#lib/shared/loader-context";
import { queryKeys } from "#lib/shared/query-keys";

interface AppSettingsPageScope {
  appId: string;
  environmentId: string;
}

export async function prefetchAppSettingsPage(
  queryClient: QueryClient,
  scope: AppSettingsPageScope,
): Promise<void> {
  const queryKey = queryKeys.app.settingsPage(scope.appId, scope.environmentId);
  try {
    const result = await queryClient.fetchQuery({
      queryKey,
      queryFn: () => loadAppSettingsPage({ data: scope }),
    });
    if (!result.ok) throw new SectionLoaderError(result);
    const { appSettings, environmentSettings, exposureStatus } = result.data;
    if (!appSettings.ok) {
      throw new SectionLoaderError(appSettings);
    }
    queryClient.setQueryData(queryKeys.app.settings(scope.appId), appSettings.data);
    // A Member can read the App even when the separate Environment read is
    // forbidden. Leave that query uncached so AppSetupCard shows its own error.
    if (environmentSettings.ok) {
      queryClient.setQueryData(
        queryKeys.environment.settings(scope.appId, scope.environmentId),
        environmentSettings.data,
      );
    } else if (environmentSettings.status === 403) {
      queryClient.removeQueries({
        queryKey: queryKeys.environment.settings(scope.appId, scope.environmentId),
        exact: true,
      });
    } else {
      throw new SectionLoaderError(environmentSettings);
    }
    if (!exposureStatus.ok) {
      throw new SectionLoaderError(exposureStatus);
    }
    queryClient.setQueryData(
      queryKeys.environment.exposureStatus(scope.appId, scope.environmentId),
      exposureStatus.data,
    );
  } finally {
    queryClient.removeQueries({ queryKey, exact: true });
  }
}
