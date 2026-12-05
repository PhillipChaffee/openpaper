// Runs only in the diagnostic executable, after the bundled reader mounts.
(async () => {
    const article = document.querySelector("article");
    const [first, second] = article.querySelectorAll("p");
    const images = [...article.querySelectorAll("img")];
    await Promise.all(images.map(image => image.decode()));
    const answer = await window.__TAURI_INTERNALS__.invoke("host_capabilities");
    let rejected = false;
    try {
        await window.__TAURI_INTERNALS__.invoke("reader_proof_unknown");
    } catch {
        rejected = true;
    }
    const button = document.querySelector("button");
    button.click();
    const samples = [];
    for (let i = 0; i < 30; i++) {
        const start = performance.now();
        const range = document.createRange();
        range.selectNodeContents(first);
        range.setEnd(second.firstChild, second.textContent.length);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        await new Promise(requestAnimationFrame);
        samples.push(performance.now() - start);
    }
    const p95 = samples.sort((a,b) => a-b)[28];
    const useful = performance.getEntriesByName("reader-ready")[0].startTime;
    const safe = article.querySelector("script,iframe,object,embed") === null &&
        article.querySelector("pre").textContent.includes("<script") &&
        article.querySelector("pre *") === null &&
        performance.getEntriesByType("resource").every(resource => !resource.name.includes("reader-source.invalid"));
    const valid = answer.nativeReader && rejected && safe && images.length === 100 &&
        new Set(images.map(image => image.currentSrc)).size === 100 &&
        article.innerText.split(/\s+/u).length >= 50000 && getComputedStyle(article).fontSize === "32px" &&
        getSelection().toString() === first.textContent + "\n\n" + second.textContent &&
        p95 < 100 && useful <= 2000;
    window.readerProofResult = { valid, useful, p95, safe, rejected, images: images.length };
})().catch(error => { window.readerProofResult = { valid: false, error: String(error) }; });
