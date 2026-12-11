import { output, registerRedactedSecrets } from "./tinybird-process.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
const DISCOVERY_ENDPOINT = "app_audit_events";
const LOCAL_ORIGINS = ["http://localhost:7181", "http://127.0.0.1:7181"];

/**
 * Resolves the Tinybird Local workspace that `tb build` deployed into and its
 * workspace token. `tb info` reports the default workspace, which is a different
 * one in CI, so discovery starts from a built endpoint's URL instead.
 * `label` names the calling proof in every error.
 */
export async function resolveLocalBuildWorkspace(projectDir, label) {
  const endpoints = parseLocalJson(
    await output(
      "tb",
      [
        "--no-version-warning",
        "--output",
        "json",
        "endpoint",
        "ls",
        "--match",
        `^${DISCOVERY_ENDPOINT}$`,
      ],
      projectDir,
    ),
    label,
    "endpoint listing",
  );
  const endpoint = endpoints.pipes?.find((pipe) => pipe.name === DISCOVERY_ENDPOINT);
  if (typeof endpoint?.url !== "string" || !URL.canParse(endpoint.url)) {
    throw new Error(`Tinybird Local ${label} endpoint is unavailable`);
  }
  const url = new URL(endpoint.url);
  if (!LOCAL_ORIGINS.includes(url.origin)) {
    throw new Error(`Tinybird Local ${label} endpoint must use the local service`);
  }
  const readToken = url.searchParams.get("token");
  if (!readToken) throw new Error(`Tinybird Local ${label} endpoint token is unavailable`);
  registerRedactedSecrets(readToken);
  const workspace = await localJson(url.origin, "/v1/workspace", readToken, label);
  if (typeof workspace.id !== "string" || !workspace.id) {
    throw new Error(`Tinybird Local ${label} workspace identity is unavailable`);
  }
  const info = parseLocalJson(
    await output("tb", ["--no-version-warning", "--output", "json", "info"], projectDir),
    label,
    "info",
  );
  const userToken = info.local?.user_token;
  if (typeof userToken !== "string" || !userToken) {
    throw new Error(`Tinybird Local ${label} user token is unavailable`);
  }
  registerRedactedSecrets(userToken);
  const workspaces = await localJson(url.origin, "/v1/user/workspaces", userToken, label);
  const workspaceToken = workspaces.workspaces?.find((item) => item.id === workspace.id)?.token;
  if (typeof workspaceToken !== "string" || !workspaceToken) {
    throw new Error(`Tinybird Local ${label} build workspace token is unavailable`);
  }
  registerRedactedSecrets(workspaceToken);
  return { origin: url.origin, workspaceToken };
}

function parseLocalJson(raw, label, subject) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Tinybird Local ${label} ${subject} returned invalid JSON`);
  }
}

async function localJson(origin, path, token, label) {
  const response = await fetch(new URL(path, origin), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Tinybird Local ${label} workspace lookup failed with HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      throw new Error(`Tinybird Local ${label} workspace lookup returned invalid JSON`);
    }
    throw cause;
  }
}
