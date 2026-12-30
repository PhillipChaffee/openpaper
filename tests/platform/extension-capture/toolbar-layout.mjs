import assert from "node:assert/strict";

export async function verifyToolbarLayout(popup) {
  await popup.waitFor(
    () =>
      document.readyState === "complete" &&
      document.querySelector("#page")?.disabled === false &&
      document.querySelector("#reader-link")?.disabled === false,
  );
  const fonts = await popup.evaluate(async () => {
    await Promise.all([
      document.fonts.load('15px "DM Sans"'),
      document.fonts.load('600 25px "Newsreader"'),
    ]);
    await document.fonts.ready;
    return [...document.fonts]
      .filter((font) => font.status === "loaded")
      .map((font) => font.family.replaceAll('"', ""))
      .sort();
  });
  assert.deepEqual(fonts, ["DM Sans", "Newsreader"]);
  const size = await popup.evaluate(measureToolbarLayout);
  assertToolbarLayout(size);
  return size;
}

// The host browser resizes its native popup asynchronously after the DOM renders.
// Wait for five consecutive unchanged frames of viewport dimensions alone.
export async function measureToolbarLayout() {
  const viewport = () => [
    innerWidth,
    innerHeight,
    document.documentElement.clientWidth,
    document.documentElement.clientHeight,
  ];
  let previous = viewport();
  let stable = 0;
  const deadline = performance.now() + 5000;
  while (stable < 5 && performance.now() < deadline) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const current = viewport();
    stable = current.every((value, index) => value === previous[index])
      ? stable + 1
      : 0;
    previous = current;
  }
  const [width, height, clientWidth, clientHeight] = previous;
  const root = document.documentElement;
  const body = document.body;
  const bodyWidth = body.getBoundingClientRect().width;
  const outside = [];
  for (const element of body.querySelectorAll(
    "button, input, summary, section, p",
  )) {
    const { left, right } = element.getBoundingClientRect();
    if ((left < 0 || right > clientWidth) && outside.length < 5)
      outside.push({ tag: element.tagName, left, right });
  }
  return {
    stable: stable === 5,
    width,
    height,
    clientWidth,
    clientHeight,
    scroll: root.scrollWidth,
    bodyWidth,
    bodyScroll: body.scrollWidth,
    outside,
  };
}

export function assertToolbarLayout(size) {
  const diagnostic = JSON.stringify(size);
  assert.ok(size.stable, "Toolbar viewport did not settle: " + diagnostic);
  assert.ok(size.width >= 280 && size.scroll <= size.width, diagnostic);
  assert.ok(
    size.scroll <= size.clientWidth &&
      size.bodyWidth <= size.clientWidth &&
      size.bodyScroll <= size.clientWidth &&
      size.outside.length === 0,
    diagnostic,
  );
}
