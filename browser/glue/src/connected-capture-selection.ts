import type { ConnectedCaptureView } from "./connected-delivery";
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
export type StageSelection<View> = View extends LinkedCaptureView
  ? [article: ConnectedArticle, filing?: "archive"] | FolderSelection
  : [article: ConnectedArticle, filing?: never];
export type DiscardSelection<View, Filing> = [
  id: string,
  filing?: View extends LinkedCaptureView ? Filing : never,
  ...proof: [Filing] extends [FolderId]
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
} & ([Filing] extends [FolderId]
  ? { beginHash: string }
  : { beginHash?: string });
