import { expect, it, vi } from "vitest";
import { downloadArticles } from "./article-download";
import { downloadAction } from "./download-action";
import { binding, identity } from "./favorites-transport-fixture";

vi.mock("./article-download", () => ({ downloadArticles: vi.fn() }));

it("triggers an independent preference pass after a verified manual or automatic download", async () => {
  const download = { disabled: false, isConnected: true } as HTMLButtonElement;
  const downloadStatus = { value: "" } as HTMLOutputElement;
  const sync = vi.fn();
  const refresh = vi.fn(async () => {});
  const run = downloadAction(
    {} as IDBDatabase,
    { download, downloadStatus },
    {
      binding,
      identity,
      current: () => true,
      active: () => true,
      recheck: async () => {},
      reader: () => Promise.resolve(refresh),
      favorites: {
        current: () => true,
        present: vi.fn(),
        choose: vi.fn(),
        sync,
      },
    },
  );
  vi.mocked(downloadArticles)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(Error("Offline"));
  expect(await run()).toBe(true);
  expect(sync).toHaveBeenCalledOnce();
  expect(downloadStatus.value).toContain("downloaded");
  expect(await run(new AbortController().signal)).toBe(false);
  expect(downloadStatus.value).toContain("page limit");
  expect(sync).toHaveBeenCalledTimes(2);
  expect(await run()).toBe(false);
  expect(sync).toHaveBeenCalledTimes(2);
  expect(downloadStatus.value).toContain("Download stopped");
  expect(refresh).toHaveBeenCalledTimes(3);
});
