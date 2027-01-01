import { expect, it, vi } from "vitest";
import {
  mount,
  attachDownload,
  tagLookupService,
} from "./folio-tag-cache-fixture";
import { list } from "./articles-fixture";
import { downloadArticles } from "./article-download";
import { identity } from "./favorites-transport-fixture";
import { currentSession } from "./session";
import * as names from "./tag-names";

/** Pause the selected read until the test restores connectivity.
 * @param stage - Snapshot or session check used by this click.
 * @param paused - Gate released after the offline and online events.
 */
async function holdRead(stage: string, paused: () => Promise<void>) {
  if (stage === "session")
    vi.mocked(currentSession).mockImplementationOnce(async () => {
      await paused();
      return identity;
    });
  else {
    const snapshot: unknown = await list();
    list.mockImplementationOnce(async () => {
      await paused();
      return snapshot;
    });
  }
}

it.each(["session", "snapshot"])(
  "retires an online click across a disconnect during the %s read and accepts a fresh click",
  async (stage) => {
    const reads = vi.spyOn(names, "readTagNames");
    const lookup = vi.spyOn(names, "refreshTagNames");
    const post = tagLookupService();
    const reader = await mount(
      "online-click-" + crypto.randomUUID(),
      true,
      false,
    );
    const signal = { onLine: false };
    const connect = (online: boolean) => {
      signal.onLine = online;
      reader.events.dispatchEvent(new Event(online ? "online" : "offline"));
    };
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = vi.fn(() => waiting);
    try {
      await reads.mock.results.at(-1)?.value;
      vi.stubGlobal("navigator", signal);
      connect(true);
      vi.mocked(currentSession).mockReset().mockResolvedValue(identity);
      vi.mocked(downloadArticles).mockResolvedValue(true);
      await holdRead(stage, paused);
      const action = attachDownload(reader);
      const clicking = action.click();
      await vi.waitFor(() => {
        expect(paused).toHaveBeenCalledOnce();
      });
      connect(false);
      connect(true);
      release();
      await clicking;
      await reads.mock.results.at(-1)?.value;
      await Promise.allSettled(
        lookup.mock.results.map((call): unknown => call.value),
      );
      expect(post.mock.calls.map(([url]) => url)).toEqual([]);
      expect(reader.labels()[0]).toBe("Tag 1");
      await reader.choose("tag");
      await action.click();
      await vi.waitFor(() => {
        expect(reader.labels()[0]).toBe("Field 1 · Tag 1");
      });
      expect(reader.labels().at(-1)).toBe("Last · Tag 65");
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      release();
      reads.mockRestore();
      lookup.mockRestore();
      reader.db.close();
    }
  },
);
