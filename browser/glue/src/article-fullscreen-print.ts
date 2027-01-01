/** Build the printable article in normal page flow, outside the fixed full-screen layer.
 * @param target - The live Folio opening with its title and optional original URL.
 * @param body - The confirmed plaintext viewport for the same opening.
 * @returns The sibling to remove once printing ends or this opening retires.
 */
export function fullscreenPrintCopy(target: HTMLElement, body: HTMLElement) {
  const copy = document.createElement("div");
  copy.className = "folio-print";
  const heading = target.querySelector<HTMLHeadingElement>(":scope > h2");
  const source = target.querySelector<HTMLElement>(":scope > small.folio-url");
  if (heading) {
    const title = document.createElement("h2");
    title.dir = heading.dir;
    title.textContent = heading.textContent;
    copy.append(title);
  }
  if (source) {
    const url = document.createElement("small");
    url.dir = source.dir;
    url.textContent = source.textContent;
    copy.append(url);
  }
  const text = document.createElement("div");
  text.className = "article-text";
  text.textContent = body.textContent;
  copy.append(text);
  target.after(copy);
  return copy;
}
