import { runSearchWorker, type WorkerReply } from "./article-search-client";
import type { NotePage, NoteSelection } from "./notes-library-source";

export type { NotePage, NoteRow } from "./notes-library-source";
export type NotesRequest = NoteSelection & { database: string };
export type NotesReply = WorkerReply<NotePage | undefined>;

/** Search one page of verified local highlights in a dedicated worker.
 * @param args - Selected database, replica, query and offset; owning panel, cancellation signal and synchronous ownership check.
 * @returns A bounded page of note records, or undefined for an invalid query.
 */
export function searchNotesInWorker(
  ...args: [
    request: NotesRequest,
    panel: HTMLElement,
    signal: AbortSignal,
    current: () => boolean,
  ]
): Promise<NotePage | undefined> {
  const [request, panel, signal, current] = args;
  return runSearchWorker<NotePage | undefined>(
    new URL("./notes-library-worker.js", import.meta.url),
    request,
    { panel, signal, current },
  );
}
