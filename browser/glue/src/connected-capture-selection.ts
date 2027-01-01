import type { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import { isCaptureFolderId } from "./connected-capture-filing";
import type { ConnectedCaptureView } from "./connected-delivery";
import { isCaptureTagFiling, type TagFiling } from "./connected-capture-tags";
import type {
  CaptureFiling,
  ConnectedArticle,
  ConnectedPendingCapture,
} from "./connected-capture-wire";

export type LinkedCaptureView = ConnectedCaptureView & {
  linkedOrigin: string;
  expectedQueueGeneration?: number;
};

/**
 * Detect the queue selected by the caller, including through structural typing.
 * @param view - Reader or linked extension selection.
 * @returns Whether the view names an independent linked-reader origin.
 */
export function isLinked(
  view: ConnectedCaptureView,
): view is LinkedCaptureView {
  return "linkedOrigin" in view;
}

type FolderId = `folder:${string}`;
export type FolderSelection = [
  article: ConnectedArticle,
  filing: FolderId,
  folderTitle: string,
];
export type FolderDraft = ConnectedPendingCapture & {
  filing: FolderId;
  folderTitle: string;
  beginHash: string;
};
export type TagSelection = [
  article: ConnectedArticle,
  filing: TagFiling,
  tagTitles: readonly string[],
];
export type TaggedDraft = ConnectedPendingCapture & {
  filing: TagFiling;
  tagTitles: string[];
  beginHash: string;
};
export type StageSelection<View> = View extends LinkedCaptureView
  ? | [article: ConnectedArticle, filing?: "archive"]
    | FolderSelection
    | TagSelection
  : [article: ConnectedArticle, filing?: never];
export type DiscardSelection<View, Filing> = [
  id: string,
  filing?: View extends LinkedCaptureView ? Filing : never,
  ...proof: [Filing] extends [FolderId | TagFiling]
    ? [beginHash: string]
    : [beginHash?: string],
];
export type ExpectedCapture = Pick<
  ConnectedPendingCapture,
  "id" | "filing" | "beginHash"
>;
export type CaptureAction<Filing extends CaptureFiling = CaptureFiling> = {
  id: string;
  filing?: Filing;
  deliver: (body: string) => Promise<Uint8Array>;
} & ([Filing] extends [FolderId | TagFiling]
  ? { beginHash: string }
  : { beginHash?: string });

export const pendingChanged = "The selected pending save has changed.";

/** Folder and tagged drafts require proof of the exact Begin originally displayed.
 * @param plan - Verifier for the independently selected row.
 * @param filing - Durable selection on the row.
 * @param beginHash - Digest from the selected draft, or an in-flight verifier.
 * @throws When the selected draft lacks its required digest or the original Begin changed.
 */
export function requireSelectedBegin(
  plan: CapturePlan,
  filing: CaptureFiling | undefined,
  beginHash: string | undefined,
) {
  if (
    beginHash === undefined &&
    !isCaptureFolderId(filing) &&
    !isCaptureTagFiling(filing)
  )
    return;
  if (plan.hash() !== beginHash) throw Error(pendingChanged);
}
