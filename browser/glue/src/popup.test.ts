import { expect, it, vi } from "vitest";
import {
  fixture,
  openLibrary,
  replay,
  stagePage,
  readRow,
  query,
  executeScript,
  contains,
  request,
  addListener,
  library,
  desktop,
  id,
  permission,
  desktopReceipt,
  snapshot,
  receipt,
} from "./popup-test-fixture";

it("keeps active save options available and presents destination and receipts separately", async () => {
  const view = fixture();
  const address = view["input[type=url]"];
  const options = view["#save-options"];
  address.value = "";
  await import("./popup");
  expect(view.output.textContent).toBe("Ready to save.");
  expect(view["#library-id"].textContent).toBe(
    "Browser library ID: " + library,
  );
  expect(options.open).toBe(false);
  address.value = snapshot.url;
  address.oninput();
  expect(options.open).toBe(true);
  options.open = false;
  options.ontoggle();
  expect(options.open).toBe(true);
  address.value = "";
  address.oninput();
  view.picker.files = [new File(["body"], "chosen.txt")];
  view.picker.onchange();
  expect(view["#capture-attachment"].textContent).toBe(
    "Attachment: chosen.txt",
  );
  options.open = false;
  options.ontoggle();
  expect(options.open).toBe(true);
  view.picker.files = [];
  view.picker.onchange();
  view.target.value = " " + desktop + " ";
  view.target.oninput();
  expect(view["#capture-destination"].textContent).toBe(
    "Save to desktop library " + desktop,
  );
  options.open = false;
  options.ontoggle();
  expect(options.open).toBe(true);
  view.target.value = "";
  view.target.oninput();
  options.open = false;
  options.ontoggle();
  expect(options.open).toBe(false);
  expect(view["#options-active"].textContent).toBe("");
});

it("retains the manual result near the action and restores keyboard focus", async () => {
  const view = fixture();
  await import("./popup");
  const option = view["#save-options"];
  view.focus.activeElement = view.save;
  stagePage.mockImplementationOnce(() => {
    view.focus.activeElement = view.focus.body;
    return Promise.resolve(id);
  });
  replay.mockResolvedValueOnce([receipt()]);
  view.form.onsubmit({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(view.output.scrollIntoView).toHaveBeenCalledOnce();
  });
  expect(view["#manual-result"].append).toHaveBeenCalledWith(
    view["#capture-result"],
  );
  expect(view.output.scrollIntoView).toHaveBeenCalledOnce();
  expect(view.save.focus).toHaveBeenCalledWith({ preventScroll: true });
  view["input[type=url]"].value = "";
  option.open = false;
  option.ontoggle();
  expect(view["#quick-result"].append).toHaveBeenCalledWith(
    view["#capture-result"],
  );
  view["input[type=url]"].value = snapshot.url;
  view.focus.activeElement = view.save;
  view.form.onsubmit({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(view.output.scrollIntoView).toHaveBeenCalledTimes(2);
  });
  expect(view.save.focus).toHaveBeenCalledOnce();
});

it("recovers first-use failures and renders durable receipts and pending quota remediation", async () => {
  const view = fixture();
  openLibrary.mockRejectedValueOnce(new Error("Opening failed"));
  await import("./popup");
  expect(view.output.textContent).toMatch(
    /Library unavailable.*Opening failed/,
  );
  await view.page.onclick();
  expect(stagePage).not.toHaveBeenCalled();
  expect(view.retry.hidden).toBe(false);
  replay.mockImplementationOnce((_db, failed) => {
    failed?.("capture:full", new DOMException("Full", "QuotaExceededError"));
    failed?.("capture:unknown", undefined);
    failed?.("capture:replayed", new Error("Raced"));
    return Promise.resolve([receipt()]);
  });
  readRow
    .mockResolvedValueOnce({ native: false })
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(receipt());
  await view.retry.onclick();
  expect(view.receipts.entries).toHaveLength(1);
  expect(view.receipts.entries[0]?.entries).toMatchObject([
    {
      tag: "span",
      className: "receipt-id",
      textContent: "item:" + id + " · " + library,
    },
  ]);
  expect(view["#library-id"].textContent).toBe(
    "Browser library ID: " + library,
  );
  expect(view.output.textContent).toContain("Queued for retry:");
  expect(view.output.textContent).toContain(
    "capture:unknown, capture:replayed",
  );
  expect(view.output.textContent).toContain("Free device storage");
  expect(view.page.disabled).toBe(false);
  expect(view.retry.hidden).toBe(true);
  expect(view.close).toHaveBeenCalledOnce();
});

it("preserves an attachment through staging quota failure and consumes it only after staging", async () => {
  const view = fixture();
  await import("./popup");
  const file = new File(["body"], "attachment.txt");
  view.picker.files = [file];
  view.picker.value = file.name;
  view.picker.onchange();
  expect(view["#capture-attachment"].textContent).toBe(
    "Attachment: attachment.txt",
  );
  stagePage.mockRejectedValueOnce(
    new DOMException("Full", "QuotaExceededError"),
  );
  const preventDefault = vi.fn();
  view.form.onsubmit({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  await vi.waitFor(() => {
    expect(view.save.disabled).toBe(false);
  });
  expect(view.output.textContent).toContain("Choose a smaller attachment");
  expect(view.picker.value).toBe(file.name);
  replay.mockResolvedValueOnce([receipt()]);
  view.form.onsubmit({ preventDefault });
  await vi.waitFor(() => {
    expect(view.save.disabled).toBe(false);
  });
  expect(stagePage).toHaveBeenLastCalledWith(view.db, library, {
    url: snapshot.url,
    file,
  });
  expect(view.picker.value).toBe("");
  expect(view.output.textContent).toContain("Saved in extension library");
  expect(view.close).toHaveBeenCalledTimes(3);
});

it("reads the active tab and preserves a replacement attachment chosen during staging", async () => {
  const view = fixture();
  await import("./popup");
  const first = new File(["one"], "first.txt");
  const second = new File(["two"], "second.txt");
  view.picker.files = [first];
  stagePage.mockImplementationOnce(() => {
    view.picker.files = [second];
    view.picker.value = second.name;
    return Promise.resolve(id);
  });
  replay.mockResolvedValueOnce([receipt()]);
  await view.page.onclick();
  expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 42 },
    func: (await import("./extension-page")).readActivePage,
  });
  expect(stagePage).toHaveBeenCalledWith(view.db, library, {
    ...snapshot,
    file: first,
  });
  expect(view.picker.value).toBe(second.name);
  expect(request).not.toHaveBeenCalled();
});

it("explains missing page access and preserves other injection errors", async () => {
  const view = fixture();
  await import("./popup");
  executeScript.mockRejectedValueOnce(
    new Error("Cannot access contents of url"),
  );
  await view.page.onclick();
  expect(view.output.textContent).toMatch(/Open Openpaper from the toolbar/);
  executeScript.mockRejectedValueOnce(new Error("Other injection failure"));
  await view.page.onclick();
  expect(view.output.textContent).toBe("Error: Other injection failure");
  const unavailable = "Page unavailable. Use Save URL";
  executeScript.mockResolvedValueOnce([]).mockResolvedValueOnce([{}]);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([{}]);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  await view.page.onclick();
  expect(view.output.textContent).toContain(unavailable);
  expect(view.page.disabled).toBe(false);
  expect(stagePage).not.toHaveBeenCalled();
});

it("requests desktop permission within the click gesture and re-requests a revoked grant only on Retry", async () => {
  const view = fixture();
  await import("./popup");
  view.target.value = " " + desktop + " ";
  view.target.oninput();
  expect(view["#capture-destination"].textContent).toBe(
    "Save to desktop library " + desktop,
  );
  request.mockResolvedValueOnce(false);
  const denied = view.page.onclick();
  expect(request).toHaveBeenCalledWith(permission);
  expect(query).not.toHaveBeenCalled();
  await denied;
  expect(view.output.textContent).toMatch(/Desktop host access was declined/);
  expect(view.retry.hidden).toBe(true);
  replay.mockImplementationOnce((_db, failed) => {
    failed?.(id, new Error("Disconnected"));
    return Promise.resolve([]);
  });
  readRow.mockResolvedValueOnce({
    native: true,
    destination: { Local: desktop },
  });
  await view.page.onclick();
  expect(stagePage).toHaveBeenCalledWith(view.db, { desktop }, snapshot);
  expect(view.output.textContent).toContain("Unconfirmed desktop captures:");
  expect(view.retry.hidden).toBe(false);
  expect(view.page.disabled).toBe(true);
  view.target.value = "library:replacement";
  await view.page.onclick();
  expect(stagePage).toHaveBeenCalledOnce();
  const listener = addListener.mock.calls[0]?.[0];
  if (!listener) throw new Error("Permission removal listener missing");
  listener({});
  listener({ permissions: ["tabs"] });
  listener(permission);
  request.mockResolvedValueOnce(false);
  const retry = view.retry.onclick();
  expect(request).toHaveBeenCalledTimes(3);
  await retry;
  expect(view.output.textContent).toContain(`declined for ${desktop}`);
  replay.mockResolvedValueOnce([receipt(id, desktop)]);
  await view.retry.onclick();
  expect(request).toHaveBeenCalledTimes(4);
  expect(view.output.textContent).toBe(desktopReceipt);
  expect(view.retry.hidden).toBe(true);
  expect(view.page.disabled).toBe(false);
});

it("restores pending desktop destinations on startup and retries until the requested receipt exists", async () => {
  const view = fixture();
  replay.mockImplementationOnce((_db, failed) => {
    failed?.(id, new Error("Offline"));
    failed?.("capture:other", new Error("Offline"));
    return Promise.resolve([]);
  });
  readRow
    .mockResolvedValueOnce({ native: true, destination: { Local: desktop } })
    .mockResolvedValueOnce({
      native: true,
      destination: { Local: "library:other" },
    });
  contains.mockResolvedValueOnce(false);
  await import("./popup");
  expect(request).not.toHaveBeenCalled();
  expect(view.output.textContent).toMatch(
    /capture:current in library:desktop, capture:other in library:other/,
  );
  await view.retry.onclick();
  expect(request).toHaveBeenCalledOnce();
  expect(view.output.textContent).toContain("has no confirmed receipt");
  expect(view.retry.hidden).toBe(false);
  replay.mockResolvedValueOnce([receipt(id, desktop)]);
  await view.retry.onclick();
  expect(request).toHaveBeenCalledOnce();
  expect(view.output.textContent).toBe(desktopReceipt);
});
