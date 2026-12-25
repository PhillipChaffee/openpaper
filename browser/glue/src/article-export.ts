const downloadLifetime = 1000;

/**
 * Request a browser download of one checked JSON document.
 * @param portable - UTF-8 article export produced by the confirmed Rust view.
 */
function saveArticle(portable: string) {
  const url = URL.createObjectURL(
    new Blob([portable], { type: "application/json" }),
  );
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "openpaper-article.json";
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
      saveArticle(portable);
      status.textContent = "";
    } catch {
      status.textContent = "Unable to save this article.";
    }
  };
}
