// The reader renders canonical text as text nodes, including text inside marks.
function characterRects(article, scalars) {
  const offsets = new Uint32Array(scalars.length + 1);
  for (let i = 0; i < scalars.length; i++) {
    offsets[i + 1] = offsets[i] + scalars[i].length;
  }
  const nodes = [];
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  let units = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.length) nodes.push({ node, start: units });
    units += node.length;
  }
  const range = document.createRange();
  return (index) => {
    let low = 0, high = nodes.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (nodes[middle].start <= offsets[index]) low = middle;
      else high = middle;
    }
    const { node, start } = nodes[low];
    range.setStart(node, offsets[index] - start);
    range.setEnd(node, offsets[index + 1] - start);
    return range.getBoundingClientRect();
  };
}

export function bindReadingPosition(article, button, key, revision, scalars, status) {
  const scope = JSON.stringify([key.library, key.store, key.capture, key.item, revision]);
  const progress = "openpaper:reader:position:1:" + scope;
  const preference = "openpaper:reader:large-type:1";
  const rect = characterRects(article, scalars);
  let anchor = 0;
  let top = 0;
  let width = article.clientWidth;
  let height = article.clientHeight;
  const layoutChanged = () => article.clientWidth !== width || article.clientHeight !== height;
  const read = (name) => {
    try { return localStorage.getItem(name); }
    catch { status.textContent = "Reading preferences are unavailable."; return null; }
  };
  const write = (name, value) => {
    try { localStorage.setItem(name, value); }
    catch { status.textContent = "Reading preferences could not be saved."; }
  };
  const remembered = Number(read(progress));
  if (Number.isSafeInteger(remembered) && remembered >= 0 && remembered < scalars.length) anchor = remembered;
  function applySize(large) {
    article.classList.toggle("large", large);
    button.setAttribute("aria-pressed", String(large));
  }
  function restore() {
    if (!anchor) article.scrollTop = 0;
    else if (scalars.length) {
      const line = rect(anchor);
      article.scrollTop += line.top - article.getBoundingClientRect().top - article.clientTop;
    }
    top = article.scrollTop;
    width = article.clientWidth;
    height = article.clientHeight;
  }
  function checkpoint() {
    if (layoutChanged()) { restore(); return; }
    if (!article.isConnected || article.scrollTop === top || !scalars.length) return;
    const edge = article.getBoundingClientRect().top + article.clientTop;
    let low = 0, high = scalars.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (rect(middle).bottom <= edge) low = middle + 1;
      else high = middle;
    }
    anchor = article.scrollTop === 0 ? 0 : low;
    top = article.scrollTop;
    write(progress, String(anchor));
  }
  applySize(read(preference) === "true");
  restore();
  button.onclick = () => {
    checkpoint();
    const large = !article.classList.contains("large");
    applySize(large);
    write(preference, String(large));
    restore();
  };
  const layout = new ResizeObserver(() => {
    if (layoutChanged()) restore();
  });
  layout.observe(article);
  article.addEventListener("scroll", checkpoint);
  window.addEventListener("pagehide", checkpoint);
  return () => {
    checkpoint();
    layout.disconnect();
    window.removeEventListener("pagehide", checkpoint);
  };
}
