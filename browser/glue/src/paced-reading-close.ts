/** Observe closing transitions even when native toggle events are coalesced.
 * @param panel - The playback disclosure, whose open attribute tracks each change.
 * @param close - Release the cursor, checkpointing normal pace exits.
 * @returns Observer scoped exclusively to this disclosure.
 */
export function watchPacedClose(
  panel: HTMLDetailsElement,
  close: (checkpoint: boolean) => void,
) {
  const observer = new MutationObserver((records) => {
    const closed = records.findIndex((record, index) => {
      if (record.target !== panel || record.oldValue === null) return false;
      const next = records
        .slice(index + 1)
        .find((change) => change.target === panel);
      return next ? next.oldValue === null : !panel.open;
    });
    if (closed < 0) return;
    // The new member gains its open attribute before the native group closes its peer.
    // Reading the mutation pair also handles a Summary opened and closed in the same task.
    const opening = records[closed - 1];
    const switchedToSummary =
      opening?.oldValue === null &&
      opening.target instanceof HTMLDetailsElement &&
      opening.target.matches(".article-summary") &&
      opening.target.name === panel.name &&
      opening.target.parentElement === panel.parentElement;
    close(!switchedToSummary);
  });
  observer.observe(panel.parentElement ?? panel, {
    subtree: true,
    attributes: true,
    attributeFilter: ["open"],
    attributeOldValue: true,
  });
  return observer;
}
