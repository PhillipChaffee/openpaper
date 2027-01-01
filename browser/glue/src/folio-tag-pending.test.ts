import { expect, it, vi } from "vitest";
import {
  attachDownload,
  mount,
  tagLookupService,
  tags,
} from "./folio-tag-cache-fixture";
import { downloadArticles } from "./article-download";
import { identity, remote } from "./favorites-transport-fixture";
import { currentSession } from "./session";
import * as names from "./tag-names";

/** Hold the first read while the retained reader repaints.
 * @returns A promise for the fixture and its release callback.
 */
function hold() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}

it.each(["complete", "page limit", "failed"])(
  "keeps the original online tag POST during a %s manual repaint",
  async (outcome) => {
    const service = tagLookupService();
    vi.mocked(currentSession).mockReset().mockResolvedValue(identity);
    const first = hold();
    const post = vi.fn<typeof fetch>(async (...args) => {
      const reply = await service(...args);
      if (service.mock.calls.length === 1) await first.waiting;
      return reply;
    });
    vi.stubGlobal("fetch", post);
    const reader = await mount("overlap-" + crypto.randomUUID(), true);
    try {
      await vi.waitFor(() => {
        expect(post).toHaveBeenCalledOnce();
      });
      if (outcome === "failed")
        vi.mocked(downloadArticles).mockRejectedValueOnce(
          Error("Download failed"),
        );
      else
        vi.mocked(downloadArticles).mockResolvedValueOnce(
          outcome === "complete",
        );
      await attachDownload(reader).click();
      expect(post.mock.calls.map(([url]) => url)).toEqual(["/v2/tags/names"]);
      first.release();
      await vi.waitFor(() => {
        expect(reader.labels().at(-1)).toBe("Last · Tag 65");
      });
      expect(reader.labels()[0]).toBe("Field 1 · Tag 1");
      expect(post).toHaveBeenCalledTimes(2);
      expect(currentSession).toHaveBeenCalledOnce();
    } finally {
      first.release();
      reader.db.close();
    }
  },
);

it("resolves missing LAN labels while the passive offline cache read is still pending", async () => {
  const first = hold();
  const read = names.readTagNames;
  const reads = vi
    .spyOn(names, "readTagNames")
    .mockImplementationOnce(async (...args) => {
      await first.waiting;
      return read(...args);
    });
  const post = tagLookupService();
  const reader = await mount("overlap-lan-" + crypto.randomUUID(), true, false);
  try {
    expect(reads).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
    vi.mocked(downloadArticles).mockResolvedValueOnce(true);
    await attachDownload(reader).click();
    expect(reader.labels().at(-1)).toBe("Last · Tag 65");
    first.release();
    await reads.mock.results[0]?.value;
    expect(post).toHaveBeenCalledTimes(2);
    expect(currentSession).toHaveBeenCalledOnce();
  } finally {
    first.release();
    reads.mockRestore();
    reader.db.close();
  }
});

it("retries a failed tag batch while its final cache reread is pending", async () => {
  const release = hold();
  const started = hold();
  const read = names.readTagNames;
  const reads = vi
    .spyOn(names, "readTagNames")
    .mockImplementationOnce(read)
    .mockImplementationOnce(async (...args) => {
      const partial = await read(...args);
      started.release();
      await release.waiting;
      return partial;
    });
  const post = tagLookupService(503).mockResolvedValueOnce(
    Response.json({
      destination: remote,
      epoch: identity.epoch,
      names: [{ tag: tags.at(-1), name: "Recovered" }],
    }),
  );
  vi.mocked(currentSession).mockReset().mockResolvedValue(identity);
  const reader = await mount("retry-after-503-" + crypto.randomUUID(), true);
  try {
    await started.waiting;
    expect(post).toHaveBeenCalledTimes(2);
    vi.mocked(downloadArticles).mockResolvedValueOnce(true);
    await attachDownload(reader).click();
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls[2]?.[1]?.body).toEqual(
      post.mock.calls[1]?.[1]?.body,
    );
    expect(reader.labels().at(-1)).toBe("Recovered · Tag 65");
    release.release();
    await reads.mock.results[1]?.value;
    expect(reader.labels()[0]).toBe("Field 1 · Tag 1");
    expect(reader.labels().at(-1)).toBe("Recovered · Tag 65");
  } finally {
    release.release();
    reads.mockRestore();
    reader.db.close();
  }
});
