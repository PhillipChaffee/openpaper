import { expect, it, vi } from "vitest";
import {
  attachDownload,
  mount,
  tagLookupService,
  tags,
} from "./folio-tag-cache-fixture";
import { list } from "./articles-fixture";
import { downloadArticles } from "./article-download";
import * as names from "./tag-names";

const pageLimit = "page limit";
const roundTrip = "away and back";
const switchTag = "switch tag";

/** Hold the download or the following snapshot until the view or connection changes.
 * @param change - Race scenario and corresponding feed outcome.
 * @param beforeDownload - Whether to hold the feed itself.
 * @param paused - Gate for the pending operation.
 */
async function pauseAtDownloadOrSnapshot(
  change: string,
  beforeDownload: boolean,
  paused: () => Promise<void>,
) {
  if (beforeDownload)
    vi.mocked(downloadArticles).mockImplementationOnce(async () => {
      await paused();
      return true;
    });
  else {
    if (change === "failed")
      vi.mocked(downloadArticles).mockRejectedValueOnce(Error("Offline"));
    else
      vi.mocked(downloadArticles).mockResolvedValueOnce(change !== pageLimit);
    const snapshot: unknown = await list();
    list.mockImplementationOnce(async () => {
      await paused();
      return snapshot;
    });
  }
}

it.each([
  "clear tag",
  roundTrip,
  "failed",
  pageLimit,
  switchTag,
  "removed panel",
  "changed account",
])("retires the manual label lookup on %s", async (change) => {
  const reads = vi.spyOn(names, "readTagNames");
  const lookup = vi.spyOn(names, "refreshTagNames");
  const post = tagLookupService();
  const reader = await mount("click-" + crypto.randomUUID(), true, false);
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = vi.fn(() => waiting);
  const beforeDownload = change === "clear tag" || change === roundTrip;
  try {
    await reads.mock.results.at(-1)?.value;
    if (change === "clear tag" || change === switchTag)
      await reader.choose("tag");
    await pauseAtDownloadOrSnapshot(change, beforeDownload, paused);
    const clicking = attachDownload(reader).click();
    await vi.waitFor(() => {
      expect(paused).toHaveBeenCalledOnce();
    });
    if (beforeDownload) {
      if (change === roundTrip) await reader.choose("tag");
      await reader.choose("tag", true);
    } else {
      if (change === "removed panel") reader.root.replaceChildren();
      else if (change === "changed account")
        reader.active.mockReturnValue(false);
      else if (change === switchTag) {
        reader.picker.value = tags[1] ?? "";
        reader.picker.onchange();
      } else reader.events.dispatchEvent(new Event("offline"));
      vi.stubGlobal("navigator", { onLine: true });
      reader.events.dispatchEvent(new Event("online"));
    }
    release();
    await clicking;
    await reads.mock.results.at(-1)?.value;
    await Promise.allSettled(lookup.mock.results.map((r): unknown => r.value));
    expect(post.mock.calls.map(([url]) => url)).toEqual([]);
  } finally {
    release();
    reads.mockRestore();
    lookup.mockRestore();
    reader.db.close();
  }
});

it.each(["failed", pageLimit])(
  "can resolve online names after an unchanged %s manual repaint",
  async (result) => {
    const reads = vi.spyOn(names, "readTagNames");
    const post = tagLookupService();
    const reader = await mount(
      "online-repaint-" + crypto.randomUUID(),
      true,
      false,
    );
    try {
      await reads.mock.results.at(-1)?.value;
      await reader.choose("Notes");
      vi.stubGlobal("navigator", { onLine: true });
      if (result === "failed")
        vi.mocked(downloadArticles).mockRejectedValueOnce(
          Error("Invalid feed"),
        );
      else vi.mocked(downloadArticles).mockResolvedValueOnce(false);
      await attachDownload(reader).click();
      expect(post).toHaveBeenCalledTimes(2);
      expect(reader.labels().at(-1)).toBe("Last · Tag 65");
    } finally {
      reads.mockRestore();
      reader.db.close();
    }
  },
);
