/**
 * Track one print request until its layout returns or the reader is discarded.
 * @param button - Control owning this request and its current article.
 * @param status - Live region for a browser print failure.
 * @returns Idempotent cancellation of this request's listeners and observer.
 */
function printArticle(button: HTMLButtonElement, status: HTMLElement) {
  const media = window.matchMedia("print");
  let active = true;
  const observer = new MutationObserver(() => {
    if (!button.isConnected) cancel();
  });
  const cancel = () => {
    if (!active) return;
    active = false;
    media.removeEventListener("change", restore);
    window.removeEventListener("afterprint", restore);
    window.removeEventListener("pagehide", cancel);
    observer.disconnect();
  };
  const restore = () => {
    if (!active || media.matches) return;
    cancel();
    if (button.isConnected && document.activeElement === document.body)
      button.focus({ preventScroll: true });
  };
  media.addEventListener("change", restore);
  window.addEventListener("afterprint", restore);
  window.addEventListener("pagehide", cancel);
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    window.print();
  } catch {
    cancel();
    if (button.isConnected)
      status.textContent = "Unable to print this article.";
  }
  return cancel;
}

/**
 * Make printing available only for the connected, confirmed article.
 * A repeat request first releases any previous incomplete print lifecycle.
 * @param button - Initially hidden print action owned by the article view.
 * @param status - Accessible status region for the reader.
 */
export function bindArticlePrint(
  button: HTMLButtonElement,
  status: HTMLElement,
) {
  let cancel = () => {};
  button.hidden = false;
  button.onclick = () => {
    if (!button.isConnected) return;
    cancel();
    status.textContent = "";
    cancel = printArticle(button, status);
  };
}
