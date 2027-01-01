import { expect, it, vi } from "vitest";
import {
  mount,
  attachDownload,
  tagLookupService,
  firstTag,
  tags,
  saved,
} from "./folio-tag-cache-fixture";
import { first, search } from "./articles-fixture";
import { downloadArticles } from "./article-download";
import { identity } from "./favorites-transport-fixture";
import { currentSession } from "./session";
import * as tagNames from "./tag-names";

it("paints the first verified batch when the next lookup fails and reopens it offline", async () => {
  const database = "folio-tags-" + crypto.randomUUID();
  const post = tagLookupService(503);
  const expected = [
    ...saved.map(({ name }, i) => name + " · Tag " + String(i + 1)),
    "Tag 65",
  ];
  for (const online of [true, false]) {
    const { db, picker, labels, visibility } = await mount(database, online);
    try {
      picker.value = firstTag;
      picker.onchange();
      await vi.waitFor(() => {
        expect(labels()).toEqual(expected);
      });
      expect(picker.value).toBe(firstTag);
      expect(visibility()).toEqual([true]);
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  }
});

it("rechecks a rejected session and leaves the retired picker unchanged", async () => {
  const post = tagLookupService(401);
  const { db, picker, labels, recheck } = await mount(
    "rejected-" + crypto.randomUUID(),
    true,
  );
  try {
    await vi.waitFor(() => {
      expect(recheck).toHaveBeenCalledOnce();
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(picker.isConnected).toBe(false);
    expect(labels()[0]).toBe("Tag 1");
  } finally {
    db.close();
  }
});

it("keeps passive, failed, incomplete, automatic and filtered offline reads local", async () => {
  const reads = vi.spyOn(tagNames, "readTagNames");
  const lookup = vi.spyOn(tagNames, "refreshTagNames");
  const post = tagLookupService(503);
  const reader = await mount("local-reads-" + crypto.randomUUID(), true, false);
  const local = async () => {
    await reads.mock.results.at(-1)?.value;
    expect(lookup).not.toHaveBeenCalled();
  };
  try {
    await local();
    const action = attachDownload(reader);
    vi.mocked(downloadArticles)
      .mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    await action.click();
    await local();
    await action.click();
    await local();
    await action.internal();
    await local();
    await action.internal(new AbortController().signal);
    await local();
    reader.root.at("input").value = "filtered";
    search.mockResolvedValue({
      summaries: [first],
      folders: [],
      organization: { tags, memberships: [], order: [first.id] },
      matches: [],
    });
    await reader.root.at("form").onsubmit({ preventDefault() {} });
    await action.click();
    await local();
    search.mockRejectedValueOnce(Error("Unavailable"));
    await action.click();
    await local();
    expect(post).not.toHaveBeenCalled();
    expect(currentSession).not.toHaveBeenCalled();
  } finally {
    reads.mockRestore();
    lookup.mockRestore();
    reader.db.close();
  }
});

it("gets missing names after an explicit LAN download and reopens the cache signed out", async () => {
  const database = "lan-tags-" + crypto.randomUUID();
  const post = tagLookupService(503);
  const reader = await mount(database, true, false);
  try {
    vi.mocked(downloadArticles).mockResolvedValue(true);
    await attachDownload(reader).click();
    await vi.waitFor(() => {
      expect(reader.labels()[0]).toBe("Field 1 · Tag 1");
    });
    expect(post.mock.calls.map(([url]) => url)).toEqual([
      "/v2/tags/names",
      "/v2/tags/names",
    ]);
  } finally {
    reader.db.close();
  }
  const reopened = await mount(database, false);
  try {
    await vi.waitFor(() => {
      expect(reopened.labels()[0]).toBe("Field 1 · Tag 1");
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(currentSession).toHaveBeenCalledOnce();
  } finally {
    reopened.db.close();
  }
});

it.each(["tag", "folder", "Archive", "Unread", "Notes"])(
  "uses cached labels when %s is selected before the LAN download",
  async (filter) => {
    const post = tagLookupService(503);
    const reader = await mount("filtered-" + crypto.randomUUID(), true, false);
    try {
      await reader.choose(filter);
      vi.mocked(downloadArticles).mockResolvedValue(true);
      await attachDownload(reader).click();
      expect(currentSession).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally {
      reader.db.close();
    }
  },
);

it.each([
  "offline transition",
  "retired selection",
  "new search",
  "tag",
  "folder",
])(
  "retires a LAN name lookup during session verification on %s",
  async (reason) => {
    const post = tagLookupService(503);
    const reader = await mount("retire-" + crypto.randomUUID(), true, false);
    let release!: () => void;
    const pending = new Promise<typeof identity>((resolve) => {
      release = () => {
        resolve(identity);
      };
    });
    vi.mocked(currentSession).mockReset().mockReturnValueOnce(pending);
    vi.mocked(downloadArticles).mockResolvedValue(true);
    try {
      const clicking = attachDownload(reader).click();
      await vi.waitFor(() => {
        expect(currentSession).toHaveBeenCalledOnce();
      });
      if (reason === "offline transition")
        reader.events.dispatchEvent(new Event("offline"));
      else if (reason === "retired selection")
        reader.active.mockReturnValue(false);
      else if (reason === "new search") {
        reader.root.at("input").value = "filtered";
        search.mockResolvedValueOnce(undefined);
        await reader.root.at("form").onsubmit({ preventDefault() {} });
      } else {
        await reader.choose(reason);
        await reader.choose(reason, true);
      }
      release();
      await clicking;
      expect(post).not.toHaveBeenCalled();
      expect(reader.labels()[0]).toBe("Tag 1");
    } finally {
      release();
      reader.db.close();
    }
  },
);
