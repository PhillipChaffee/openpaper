import { bindReadingPosition } from "./reading-position.js";
// Native commands return plain text and immutable revision identities.
export function mountLibrary(entries, invoke) {
  const main = document.createElement("main");
  const make = (tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  const heading = make("h1", "Saved articles");
  const list = document.createElement("ul");
  const status = make(
    "p",
    entries.length ? "" : "No saved articles in this library.",
  );
  status.setAttribute("role", "status");
  main.append(heading, list, status);
  document.body.replaceChildren(main);
  let search = 0;
  let navigation = 0;
  function add(entry, hit) {
    const row = document.createElement("li");
    const button = make("button", entry.title);
    row.append(button);
    list.append(row);
    button.onclick = async () => {
      const query = search;
      const request = ++navigation;
      const current = () => query === search && request === navigation && row.isConnected;
      button.disabled = true;
      try {
        const article = await invoke("open_captured_article", {
          key: entry.key,
        });
        if (!current()) return;
        if (hit && (hit.item !== entry.key.item || hit.revision !== article.revision)) {
          throw Error("This article changed. Search again to open the current passage.");
        }
        showArticle(entry, article, invoke, hit?.ranges[0]?.range);
      } catch (error) {
        if (current()) status.textContent = String(error);
      } finally {
        button.disabled = false;
      }
    };
  }
  entries.forEach(entry => add(entry));
  const form = document.createElement("form");
  const input = document.createElement("input");
  input.type = "search";
  input.setAttribute("aria-label", "Search saved article text");
  const submit = make("button", "Search saved article text");
  form.append(input, submit);
  list.before(form);
  form.onsubmit = async event => {
    event.preventDefault();
    const generation = ++search;
    const query = input.value.trim();
    list.replaceChildren();
    status.textContent = "";
    if (!query) { entries.forEach(entry => add(entry)); return; }
    try {
      for (const entry of entries) {
        const hit = await invoke("search_passages", {key:entry.key, text:query});
        if (generation !== search || !main.isConnected) return;
        if (hit) add(entry, hit);
      }
      if (!list.children.length) status.textContent = "No matching articles.";
    } catch (error) {
      if (generation === search) status.textContent = String(error);
    }
  };
}

function showArticle(entry, article, invoke, passage) {
  const main = document.createElement("main");
  const back = document.createElement("button");
  back.textContent = "Saved articles";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  back.onclick = async () => {
    try {
      const entries = await invoke("saved_articles");
      if (main.isConnected) {
        closePosition();
        mountLibrary(entries, invoke);
      }
    } catch (error) {
      status.textContent = String(error);
    }
  };
  const title = document.createElement("h1");
  title.textContent = article.source || entry.title;
  const text = document.createElement("article");
  text.id = "captured-text";
  text.tabIndex = 0;
  text.setAttribute("aria-label", "Saved article text");
  text.textContent = article.text;
  const quality = document.createElement("p");
  quality.textContent =
    article.extraction === "Ready" ? "" : "Extraction: " + article.extraction;
  const label = document.createElement("label");
  label.textContent = "Passage note ";
  const note = document.createElement("textarea");
  label.append(note);
  const save = document.createElement("button");
  save.textContent = "Save note";
  save.disabled = true;
  const notes = document.createElement("ul");
  notes.setAttribute("aria-label", "Saved passage notes");
  const scalars = Array.from(article.text);
  for (const [, range, body] of article.notes) {
    const li = document.createElement("li"),
      quote = document.createElement("q"),
      message = document.createElement("p");
    quote.textContent = scalars
      .slice(Number(range[0]), Number(range[1]))
      .join("");
    message.textContent = body;
    li.append(quote, message);
    notes.append(li);
  }
  const boundaries = new Map();
  for (const [, part] of article.notes) {
    const a = Number(part[0]),
      b = Number(part[1]);
    if (a < b) {
      boundaries.set(a, (boundaries.get(a) || 0) + 1);
      boundaries.set(b, (boundaries.get(b) || 0) - 1);
    }
  }
  if (boundaries.size) {
    let active = 0,
      previous = 0;
    text.replaceChildren();
    for (const offset of [...boundaries.keys(), scalars.length].sort(
      (a, b) => a - b,
    )) {
      if (offset > previous) {
        const part = document.createTextNode(
          scalars.slice(previous, offset).join(""),
        );
        if (active) {
          const mark = document.createElement("mark");
          mark.append(part);
          text.append(mark);
        } else {
          text.append(part);
        }
      }
      active += boundaries.get(offset) || 0;
      previous = offset;
    }
  }
  let range, noteId;
  const update = () => {
    save.disabled = !range || !note.value.trim();
  };
  function remember() {
    const selection = getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const chosen = selection.getRangeAt(0);
    if (!text.contains(chosen.commonAncestorContainer)) return;
    const prefix = document.createRange();
    prefix.selectNodeContents(text);
    prefix.setEnd(chosen.startContainer, chosen.startOffset);
    const start = Array.from(prefix.toString()).length;
    const length = Array.from(chosen.toString()).length;
    if (
      length &&
      scalars.slice(start, start + length).join("") === chosen.toString()
    ) {
      range = [String(start), String(start + length)];
      noteId = undefined;
      status.textContent = "Selected passage: " + chosen.toString();
      update();
    }
  }
  text.onmouseup = remember;
  text.onkeyup = remember;
  note.onfocus = remember;
  note.oninput = update;
  save.onclick = async () => {
    save.disabled = true;
    const draft = {
      id: (noteId ??= "annotation:" + crypto.randomUUID()),
      revision: article.revision,
      range,
      body: note.value,
    };
    try {
      const result = await invoke("save_passage_note", {
        key: entry.key,
        note: draft,
      });
      if (main.isConnected) {
        closePosition();
        showArticle(entry, result, invoke);
      }
    } catch (error) {
      status.textContent = String(error);
      update();
    }
  };
  const size = document.createElement("button");
  size.textContent = "Large type";
  main.append(back, size, title, quality, text, label, save, status, notes);
  document.body.replaceChildren(main);
  const closePosition = bindReadingPosition(text, size, entry.key, article.revision, scalars, status);
  text.focus({ preventScroll: true });
  if (passage) {
    const range = document.createRange();
    const endpoint = offset => {
      const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const chars = Array.from(walker.currentNode.data);
        if (offset <= chars.length) return [walker.currentNode, chars.slice(0, offset).join("").length];
        offset -= chars.length;
      }
      throw Error("Search passage is outside the saved revision.");
    };
    range.setStart(...endpoint(Number(passage[0])));
    range.setEnd(...endpoint(Number(passage[1])));
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    text.scrollTop += range.getBoundingClientRect().top - text.getBoundingClientRect().top;
    remember();
  }
}
