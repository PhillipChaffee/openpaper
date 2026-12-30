// Render the original vector source with the same pinned Chromium used by the reader.
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";

const root = new URL("../../../browser/glue/", import.meta.url);
const source = await readFile(new URL("icons/openpaper.svg", root), "utf8");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const page = await browser.newPage({ offline: true, deviceScaleFactor: 1 });
  for (const [name, size, fullBleed] of [
    ...[16, 32, 48, 128].map((size) => [
      "icons/openpaper-" + size,
      size,
      false,
    ]),
    ["openpaper-192", 192, false],
    ["openpaper-512", 512, false],
    ["apple-touch-icon", 180, true],
    ["openpaper-maskable", 512, true],
  ]) {
    const data = await page.evaluate(
      async ({ source, fullBleed, size }) => {
        const svg = new DOMParser().parseFromString(source, "image/svg+xml");
        svg.documentElement.setAttribute("width", String(size));
        svg.documentElement.setAttribute("height", String(size));
        if (fullBleed) {
          svg.getElementById("tile").setAttribute("rx", "0");
          if (size === 512)
            svg
              .getElementById("paper")
              .setAttribute(
                "transform",
                "translate(256 256) scale(.84) translate(-256 -256)",
              );
        }
        const vector = new XMLSerializer().serializeToString(svg);
        const mark = new Image();
        mark.src = "data:image/svg+xml," + encodeURIComponent(vector);
        await mark.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        canvas
          .getContext("2d", { alpha: !fullBleed })
          .drawImage(mark, 0, 0, size, size);
        return canvas.toDataURL("image/png").split(",")[1];
      },
      { source, fullBleed, size },
    );
    await writeFile(new URL(name + ".png", root), Buffer.from(data, "base64"));
  }
} finally {
  await browser.close();
}
