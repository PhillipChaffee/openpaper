import { expect, it, vi } from "vitest";
import {
  readerInvitationMatches,
  type ReaderLink,
} from "./extension-reader-link";

const { executeScript } = vi.hoisted(() => ({
  executeScript:
    vi.fn<
      (call: {
        target: { tabId: number; documentIds?: string[] };
      }) => Promise<{ result: unknown; documentId?: string }[]>
    >(),
}));
vi.mock("./client", () => ({ api: { scripting: { executeScript } } }));

const link = {
  tabId: 8,
  documentId: "linked-document",
  origin: "https://reader.example",
  marker: "original invitation",
  nonce: "link",
  identity: {
    account: "account",
    library: "library",
    epoch: "epoch",
    server: "server",
    device: "device",
  },
} satisfies ReaderLink;

it("checks only the exact linked tab, document, origin and invitation", async () => {
  const { origin, marker, documentId, tabId } = link;
  const frame = { documentId, result: { origin, marker } };
  executeScript.mockResolvedValueOnce([frame]);
  expect(await readerInvitationMatches(link)).toBe(true);
  expect(executeScript.mock.lastCall?.[0].target).toEqual({
    tabId,
    documentIds: [documentId],
  });
  for (const result of [
    [],
    [{ ...frame, documentId: "changed" }],
    [{ documentId, result: { origin, marker: "" } }],
    [{ documentId, result: { origin: "https://other.example", marker } }],
  ]) {
    executeScript.mockResolvedValueOnce(result);
    expect(await readerInvitationMatches(link)).toBe(false);
  }
  executeScript.mockRejectedValueOnce(Error("The tab closed"));
  expect(await readerInvitationMatches(link)).toBe(false);
  const { documentId: omitted, ...withoutDocument } = link;
  expect(omitted).toBeDefined();
  executeScript.mockResolvedValueOnce([{ result: { origin, marker } }]);
  expect(await readerInvitationMatches(withoutDocument)).toBe(true);
  expect(executeScript.mock.lastCall?.[0].target).toEqual({ tabId });
});
