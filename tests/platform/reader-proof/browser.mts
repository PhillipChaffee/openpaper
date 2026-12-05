import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  await page.setViewportSize({ width: 320, height: 640 });
  const external = [];
  page.on('request', request => {
    if (new URL(request.url()).origin !== new URL(process.argv[2]).origin && !request.url().startsWith('data:')) external.push(request.url());
  });
  await page.goto(process.argv[2]);
  const article = page.getByRole('article');
  await article.waitFor();
  await page.reload();
  await article.waitFor();
  await article.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  assert.equal(await article.locator('img').evaluateAll(images => new Set(images.map(image => image.currentSrc)).size), 100);
  assert.equal(await article.locator('script, iframe, object, embed').count(), 0);
  assert.match(await article.locator('pre').innerText(), /<script/);
  assert.match(await article.locator('pre').innerText(), /reader-source\.invalid/);
  assert.equal(await article.locator('pre *').count(), 0);
  assert.equal(await article.locator('img').count(), 100);
  assert.ok((await article.innerText()).split(/\s+/u).length >= 50000);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await article.evaluate(el => getComputedStyle(el).fontSize), '32px');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  const measurements = await article.evaluate(async el => {
    const [first, second] = el.querySelectorAll('p');
    const samples = [];
    for (let sample = 0; sample < 30; sample++) {
      const start = performance.now();
      const range = document.createRange();
      range.setStart(first.firstChild, 0);
      range.setEnd(second.firstChild, second.textContent.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      await new Promise(requestAnimationFrame);
      if (!getSelection().toString().includes(second.textContent)) throw Error('Selection lost');
      samples.push(performance.now() - start);
    }
    return { usefulMs: performance.getEntriesByName('reader-ready')[0].startTime,
      selectionP95Ms: samples.sort((a,b) => a-b)[28], text: getSelection().toString() };
  });
  assert.equal(measurements.text, 'Ventilation changes the color of the glaze.\n\nالقياس 42 mm 漢字 e\u0301 📚');
  assert.deepEqual(external, []);
  console.log(JSON.stringify(measurements));
  assert.ok(measurements.usefulMs <= 2000 && measurements.selectionP95Ms < 100);
} finally {
  await browser.close();
}
