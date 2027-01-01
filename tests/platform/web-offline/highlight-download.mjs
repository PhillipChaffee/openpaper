import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";

async function download(view, format, extension) {
  const select = view.panel.getByRole("combobox", {
    name: "Notes format",
    exact: true,
  });
  const save = view.panel.getByRole("button", {
    name: "Export notes",
    exact: true,
  });
  await expect(select).toBeEnabled();
  await select.selectOption(format);
  const pending = view.page.waitForEvent("download");
  await save.click();
  const file = await pending;
  assert.equal(file.suggestedFilename(), `openpaper-notes.${extension}`);
  return readFile(await file.path(), "utf8");
}

export async function checkNoteDownloads(view, article, passage, offset, note) {
  const select = view.panel.getByRole("combobox", {
    name: "Notes format",
    exact: true,
  });
  await expect(select).toBeVisible();
  const status = view.panel.locator(".highlight-download").getByRole("status");
  await expect(status).toHaveCount(1);
  await expect(status).toBeEmpty();
  await view.page.evaluate(() => {
    const create = URL.createObjectURL;
    URL.createObjectURL = () => {
      URL.createObjectURL = create;
      throw Error("Synthetic local download failure");
    };
  });
  await view.panel
    .getByRole("button", { name: "Export notes", exact: true })
    .click();
  await expect(status).toHaveText("Unable to export notes. Please try again.");
  await expect(status).toBeVisible();
  assert.deepEqual(await select.locator("option").allTextContents(), [
    "Plain text",
    "Markdown",
    "HTML",
    "JSON",
  ]);
  const text = await download(view, "text", "txt");
  await expect(status).toBeEmpty();
  assert.equal(
    text,
    `${article.title}\n\nExcerpt\n${passage}\n\nNote\n${note}\n`,
  );
  const markdown = await download(view, "markdown", "md");
  assert.equal(
    markdown,
    `# Article notes\n\n\`\`\`\n${article.title}\n\`\`\`\n\n## Excerpt\n\n\`\`\`\n${passage}\n\`\`\`\n\n### Note\n\n\`\`\`\n${note}\n\`\`\`\n`,
  );
  const html = await download(view, "html", "html");
  const contents = await view.page.evaluate((source) => {
    const document = new DOMParser().parseFromString(source, "text/html");
    return Array.from(
      document.querySelectorAll("h1, blockquote, p"),
      (node) => node.textContent,
    );
  }, html);
  assert.deepEqual(contents, [article.title, passage, note]);
  const json = JSON.parse(await download(view, "json", "json"));
  const start = Array.from(article.text.slice(0, offset)).length;
  const end = start + Array.from(passage).length;
  assert.notEqual(
    start,
    offset,
    "The tested position distinguishes Unicode scalars from UTF-16 offsets",
  );
  assert.match(json.highlights[0]?.id, /^annotation:[0-9a-f-]+$/u);
  assert.deepEqual(json, {
    version: 1,
    title: article.title,
    article: {
      item: article.id,
      generation: 1,
      digest: createHash("sha256").update(article.text).digest("hex"),
    },
    highlights: [
      {
        id: json.highlights[0].id,
        revision: 3,
        start,
        end,
        quote: passage,
        note,
      },
    ],
  });
  console.log(
    "Local notes downloads: verified four actual offline files, including exact Unicode scalar coordinates.",
  );
}
