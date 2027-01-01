import { article_epub } from "../../../target/browser-store/openpaper_browser";

const downloadLifetime = 1000;

/**
 * Request a browser download of one checked publication.
 * @param blob - Content and media type to save.
 * @param filename - Local download name.
 */
export function saveArticle(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, downloadLifetime);
  }
}

/**
 * Make a confirmed export available while its article is displayed.
 * @param save - Initially hidden export control owned by the article view.
 * @param status - Article status region that can announce a local save error.
 * @param portable - Checked JSON from the same checkpoint as the visible body.
 */
export function bindArticleExport(
  save: HTMLButtonElement,
  status: HTMLElement,
  portable: string | undefined,
) {
  if (portable === undefined) return;
  save.hidden = false;
  save.onclick = () => {
    if (!save.isConnected) return;
    try {
      saveArticle(
        new Blob([portable], { type: "application/json" }),
        "openpaper-article.json",
      );
      status.textContent = "";
    } catch {
      status.textContent = "Unable to save this article.";
    }
  };
}

/**
 * Offer an EPUB download only for the displayed confirmed article.
 * @param save - Initially hidden EPUB button.
 * @param status - Accessible status region for conversion and download failures.
 * @param portable - Checked JSON from the same checkpoint as the visible body.
 */
export function bindArticleEpub(
  save: HTMLButtonElement,
  status: HTMLElement,
  portable: string | undefined,
) {
  if (portable === undefined) return;
  save.hidden = false;
  save.onclick = () => {
    if (!save.isConnected) return;
    try {
      const modified = new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
      const bytes = article_epub(portable, modified);
      saveArticle(
        new Blob([bytes.slice().buffer], { type: "application/epub+zip" }),
        "openpaper-article.epub",
      );
      status.textContent = "";
    } catch (error) {
      status.textContent = "Unable to save this article as EPUB.";
      const reason = error instanceof Error ? error.message : error;
      if (reason === "Unsupported portable article version") {
        status.textContent += " Its format version is unsupported.";
      } else if (reason === "Article contains characters unsupported by XML") {
        status.textContent += " Some characters cannot be represented in EPUB.";
      }
    }
  };
}
