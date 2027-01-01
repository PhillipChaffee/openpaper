import { api } from "./client";
import { requireNormalTab } from "./capture-consent";

/** Identity of the exact document observed during the toolbar gesture. */
export type DispatchProof = {
  addressHash: string;
  timeOrigin: number;
  entryId: string | null;
};

/** Pin the full browser-reported address for drift checks, and its public source for receipt matching.
 * @returns An eligible active tab, or null if the browser cannot identify one.
 */
async function sourceTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (
    !tab ||
    tab.id === undefined ||
    !Number.isSafeInteger(tab.id) ||
    tab.id < 0 ||
    !tab.url
  )
    return null;
  requireNormalTab(tab);
  if (tab.incognito !== false) return null;
  const address = new URL(tab.url);
  if (
    !["https:", "http:"].includes(address.protocol) ||
    address.username ||
    address.password
  )
    return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    url: tab.url,
    source: address.origin + address.pathname,
  };
}

/** Match the original browser tab across asynchronous storage and page work.
 * @param original - Active tab pinned at the gesture.
 * @returns Whether the browser still reports the same normal tab and full address.
 */
export async function stillCurrent(
  original: NonNullable<Awaited<ReturnType<typeof sourceTab>>>,
) {
  const tab = await sourceTab();
  return tab?.id === original.id && tab.url === original.url;
}

/** Read only the lifetime and history identity of the visible top frame.
 * This function is serialized into the browser's isolated world.
 * @returns Document evidence for this gesture, or null when unavailable.
 */
function probePassageDocument() {
  const navigation = (window as { navigation?: Navigation }).navigation;
  const entryId = navigation?.currentEntry?.id ?? null;
  const { timeOrigin } = performance;
  if (
    window.top !== window ||
    document.visibilityState !== "visible" ||
    !Number.isFinite(timeOrigin) ||
    timeOrigin <= 0 ||
    (navigation && !entryId)
  )
    return null;
  return { timeOrigin, entryId };
}

/** Bind the browser-reported address to the verified click's top-frame document.
 * @param tab - Normal active tab captured at the gesture.
 * @param live - Whether the popup, receipt and original tab still apply.
 * @returns Transient isolated execution target and identity, or null after a transition.
 */
export async function pinPassageDocument(
  tab: NonNullable<Awaited<ReturnType<typeof sourceTab>>>,
  live: () => boolean,
) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(tab.url),
  );
  if (!live()) return null;
  const [frame] = await api.scripting.executeScript({
    target: { tabId: tab.id },
    func: probePassageDocument,
  });
  if (!frame?.result || !live() || !(await stillCurrent(tab)) || !live())
    return null;
  const radix = 16;
  const width = 2;
  const addressHash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(radix).padStart(width, "0"),
  ).join("");
  const {
    documentId,
    result: { timeOrigin, entryId },
  } = frame;
  return {
    target: {
      tabId: tab.id,
      ...(documentId ? { documentIds: [documentId] } : {}),
    },
    proof: { addressHash, timeOrigin, entryId } satisfies DispatchProof,
  };
}

/** Observe browser tab changes from the gesture through verification and dispatch.
 * @param work - Selection attempt with the pinned tab and a synchronous liveness check.
 * @returns False if the original tab navigated, closed, or lost its active position.
 */
export async function withSourceTab(
  work: (
    tab: NonNullable<Awaited<ReturnType<typeof sourceTab>>>,
    unchanged: () => boolean,
  ) => Promise<boolean | null>,
) {
  const windows = new Set<number>();
  const tabs = new Set<number>();
  const activated = (info: { windowId: number }) => {
    windows.add(info.windowId);
  };
  const removed = (id: number) => {
    tabs.add(id);
  };
  const updated = (id: number, change: { url?: string; status?: string }) => {
    if (change.url !== undefined || change.status === "loading") tabs.add(id);
  };
  const { onActivated, onRemoved, onUpdated } = api.tabs;
  try {
    onActivated.addListener(activated);
    onRemoved.addListener(removed);
    onUpdated.addListener(updated);
    const tab = await sourceTab();
    if (!tab) return false;
    const unchanged = () =>
      !tabs.has(tab.id) &&
      (tab.windowId === undefined
        ? windows.size === 0
        : !windows.has(tab.windowId));
    return (await work(tab, unchanged)) === true && unchanged();
  } finally {
    onActivated.removeListener(activated);
    onRemoved.removeListener(removed);
    onUpdated.removeListener(updated);
  }
}
