import { describe, expect, it } from "vitest";
import {
  issueControlPanelDelegation,
  parseControlPanelOperation,
  verifyControlPanelDelegation,
} from "./control-panel-identity";

const NOW = 1_800_000_000;
const SECRET = "test-control-panel-delegation-secret-1234";
const operation = { id: "flags_create", appId: "app_1", environmentId: "env_1" } as const;

describe("Control Panel delegation", () => {
  it("authenticates actor, operation, resources, expiry, nonce, and canonical body", async () => {
    const request = jsonRequest({ key: "checkout", appId: "app_1" });
    const delegation = await issueControlPanelDelegation(request, operation, "user_1", SECRET, {
      nowSeconds: NOW,
      sessionExpiresAt: NOW + 3_600,
      nonce: "nonce_1234567890abcdef",
    });

    await expect(
      verifyControlPanelDelegation(delegation, request, operation, SECRET, NOW),
    ).resolves.toMatchObject({
      operation,
      actorId: "user_1",
      expiresAt: NOW + 30,
      nonce: "nonce_1234567890abcdef",
      bodyDigest: expect.stringMatching(/^sha256:/u),
    });
    await expect(
      verifyControlPanelDelegation(
        delegation,
        jsonRequest({ appId: "app_1", key: "checkout" }),
        operation,
        SECRET,
        NOW,
      ),
    ).resolves.not.toBeNull();
  });

  it("rejects a different request body and a forged signature", async () => {
    const request = jsonRequest({ appId: "app_1", key: "checkout" });
    const delegation = await issueControlPanelDelegation(request, operation, "user_1", SECRET, {
      nowSeconds: NOW,
      sessionExpiresAt: NOW + 30,
      nonce: "nonce_1234567890abcdef",
    });

    await expect(
      verifyControlPanelDelegation(
        delegation,
        jsonRequest({ appId: "app_1", key: "other" }),
        operation,
        SECRET,
        NOW,
      ),
    ).resolves.toBeNull();
    await expect(
      verifyControlPanelDelegation(`${delegation.slice(0, -1)}x`, request, operation, SECRET, NOW),
    ).resolves.toBeNull();
    await expect(
      verifyControlPanelDelegation(delegation, request, operation, `${SECRET}wrong`, NOW),
    ).resolves.toBeNull();
  });

  it("rejects operation, App, Environment, and expiry mismatches", async () => {
    const request = jsonRequest({ appId: "app_1", key: "checkout" });
    const delegation = await issueControlPanelDelegation(request, operation, "user_1", SECRET, {
      nowSeconds: NOW,
      sessionExpiresAt: NOW + 30,
      nonce: "nonce_1234567890abcdef",
    });

    await expect(
      verifyControlPanelDelegation(
        delegation,
        request,
        { ...operation, id: "flags_list" },
        SECRET,
        NOW,
      ),
    ).resolves.toBeNull();
    await expect(
      verifyControlPanelDelegation(
        delegation,
        request,
        { ...operation, appId: "app_2" },
        SECRET,
        NOW,
      ),
    ).resolves.toBeNull();
    await expect(
      verifyControlPanelDelegation(
        delegation,
        request,
        { ...operation, environmentId: "env_2" },
        SECRET,
        NOW,
      ),
    ).resolves.toBeNull();
    await expect(
      verifyControlPanelDelegation(delegation, request, operation, SECRET, NOW + 30),
    ).resolves.toBeNull();
  });

  it("rejects a flag_config_get delegation for a different Flag", async () => {
    const request = new Request(
      "https://control-plane.internal/apps/app_1/envs/env_1/flags/flag_1/config",
    );
    const operation = parseControlPanelOperation("GET", new URL(request.url).pathname);
    const otherFlagOperation = parseControlPanelOperation(
      "GET",
      "/apps/app_1/envs/env_1/flags/flag_2/config",
    );
    expect(operation).not.toBeNull();
    expect(otherFlagOperation).not.toBeNull();
    if (!operation || !otherFlagOperation)
      throw new Error("expected Flag Configuration operations");

    const delegation = await issueControlPanelDelegation(request, operation, "user_1", SECRET, {
      nowSeconds: NOW,
      sessionExpiresAt: NOW + 30,
      nonce: "nonce_flag_config_123456",
    });

    await expect(
      verifyControlPanelDelegation(delegation, request, otherFlagOperation, SECRET, NOW),
    ).resolves.toBeNull();
  });
});

describe("Control Panel flag_get delegation binding", () => {
  it("rejects a flag_get delegation for a different Flag or selector mode", async () => {
    const request = new Request("https://control-plane.internal/apps/app_1/flags/checkout?by=key");
    const url = new URL(request.url);
    const operation = parseControlPanelOperation("GET", url.pathname, "env_1", url.searchParams);
    const otherFlagOperation = parseControlPanelOperation(
      "GET",
      "/apps/app_1/flags/other-checkout",
      "env_1",
      "by=key",
    );
    const otherModeOperation = parseControlPanelOperation(
      "GET",
      "/apps/app_1/flags/checkout",
      "env_1",
      "by=id",
    );
    expect(operation).toEqual({
      id: "flag_get",
      appId: "app_1",
      environmentId: "env_1",
      flagId: "checkout",
      by: "key",
    });
    expect(otherFlagOperation).not.toBeNull();
    expect(otherModeOperation).not.toBeNull();
    if (!operation || !otherFlagOperation || !otherModeOperation) {
      throw new Error("expected flag_get operations");
    }

    const delegation = await issueControlPanelDelegation(request, operation, "user_1", SECRET, {
      nowSeconds: NOW,
      sessionExpiresAt: NOW + 30,
      nonce: "nonce_flag_get_1234567890",
    });

    await expect(
      verifyControlPanelDelegation(delegation, request, otherFlagOperation, SECRET, NOW),
    ).resolves.toBeNull();
    await expect(
      verifyControlPanelDelegation(delegation, request, otherModeOperation, SECRET, NOW),
    ).resolves.toBeNull();
  });
});

describe("Control Panel operation allowlist", () => {
  it("rejects disallowed methods, missing Environment scope, and invalid Flag selectors", () => {
    expect(parseControlPanelOperation("GET", "/control-panel/experiments/results")).toBeNull();
    expect(parseControlPanelOperation("PATCH", "/apps/app_1/flags", "env_1")).toBeNull();
    expect(parseControlPanelOperation("GET", "/apps/app_1/flags/checkout", "env_1")).toBeNull();
    expect(
      parseControlPanelOperation("GET", "/apps/app_1/flags/checkout", "env_1", "by=name"),
    ).toBeNull();
    expect(parseControlPanelOperation("GET", "/apps/app_1/metrics")).toBeNull();
    expect(parseControlPanelOperation("PUT", "/apps/app_1/metrics/metric_1", "env_1")).toBeNull();
    expect(parseControlPanelOperation("GET", "/apps/app_1/segments")).toBeNull();
    expect(parseControlPanelOperation("PUT", "/apps/app_1/segments/segment_1", "env_1")).toBeNull();
  });
});

function jsonRequest(body: unknown): Request {
  return new Request("https://control-plane.internal/apps/app_1/flags", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
