/** Sent only by the build's prerender request for "/", before `index.html` exists. */
export const homepagePrerenderHeader = "x-splitch-homepage-prerender";

/**
 * Serves the prerendered homepage. Only the build's prerender request may fall through to
 * Start when the asset is missing; a deployed bundle without it is a broken deploy.
 */
export async function fetchHomepageAsset(
  request: Request,
  assets: Fetcher,
): Promise<Response | undefined> {
  const asset = await assets.fetch(request);
  if (asset.status !== 404) return asset;
  if (request.headers.get(homepagePrerenderHeader) === "1") return undefined;
  throw new Error("marketing: the deployed assets are missing the prerendered index.html");
}
