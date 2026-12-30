import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  requestCaptureConsent,
  requireCaptureConsent,
  requireNormalTab,
  type CapturePermission,
} from "./capture-consent";

const data_collection = ["browsingActivity", "websiteContent"];
const permissions = ["nativeMessaging"];
const getAll = vi.fn<() => Promise<CapturePermission>>();
const request = vi.fn<(permission: CapturePermission) => Promise<boolean>>();
const api = { permissions: { getAll, request } };
const denied = "Firefox data sharing permission is required";

beforeEach(() => {
  vi.resetAllMocks();
  request.mockResolvedValue(true);
  getAll.mockResolvedValue({ data_collection, permissions });
  vi.stubGlobal("location", { protocol: "moz-extension:" });
});
afterEach(() => vi.unstubAllGlobals());

it("requests exactly the Firefox data types synchronously for an explicit Send", async () => {
  const result = requestCaptureConsent(api, "reader");
  expect(request).toHaveBeenCalledExactlyOnceWith({ data_collection });
  expect(getAll).not.toHaveBeenCalled();
  await expect(result).resolves.toBe(true);
  expect(getAll).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it("combines Firefox native host access and data consent in one desktop gesture", async () => {
  await expect(requestCaptureConsent(api, "desktop")).resolves.toBe(true);
  expect(request).toHaveBeenCalledExactlyOnceWith({
    permissions,
    data_collection,
  });
  getAll.mockResolvedValueOnce({ data_collection });
  await expect(requireCaptureConsent(api, "desktop")).rejects.toThrow(denied);
});

it("fails closed when data collection is disabled, incomplete or unavailable", async () => {
  for (const granted of [
    {},
    { data_collection: [] },
    { data_collection: ["websiteContent"] },
    { data_collection: ["browsingActivity"] },
  ]) {
    getAll.mockResolvedValueOnce(granted);
    await expect(requireCaptureConsent(api, "reader")).rejects.toThrow(denied);
  }
  getAll.mockRejectedValueOnce(Error("Unsupported API"));
  await expect(requireCaptureConsent(api, "reader")).rejects.toThrow(denied);
  request.mockResolvedValueOnce(false);
  await expect(requestCaptureConsent(api, "reader")).rejects.toThrow(denied);
  request.mockRejectedValueOnce(Error("Request rejected"));
  await expect(requestCaptureConsent(api, "reader")).rejects.toThrow(
    "Request rejected",
  );
});

it("leaves ordinary Chrome requests and local storage free of Firefox consent", async () => {
  vi.stubGlobal("location", { protocol: "chrome-extension:" });
  await expect(requestCaptureConsent(api, "reader")).resolves.toBe(true);
  await requireCaptureConsent(api, "desktop");
  expect(getAll).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(false);
  await expect(requestCaptureConsent(api, "desktop")).resolves.toBe(false);
  expect(request).toHaveBeenCalledExactlyOnceWith({ permissions });
});

it("rejects a private tab before its content can reach the outbox", () => {
  expect(() => {
    requireNormalTab({ incognito: true });
  }).toThrow("private browsing");
  expect(() => {
    requireNormalTab({ incognito: false });
  }).not.toThrow();
  expect(() => {
    requireNormalTab({});
  }).not.toThrow();
});
