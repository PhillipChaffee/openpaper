// Evaluated directly in each reader engine by the diagnostic drivers.
(async article => {
    const [first, mixed] = article.querySelectorAll("p");
    const sections = article.querySelectorAll("section p");
    const sentence = "Ventilation changes the color of the glaze.";
    const mixedText = sentence + "\n\nالقياس 42 mm 漢字 e\u0301 📚";
    const cases = [
        [first.firstChild, 0, mixed.firstChild, mixed.textContent.length, mixedText],
        [sections[0].firstChild, 0, sections[0].firstChild, sentence.length, sentence],
        [sections[99].firstChild, 0, sections[99].firstChild, sentence.length, sentence],
    ];
    const samples = [];
    for (let index = 0; index < 30; index++) {
        const [from, startOffset, to, endOffset, text] = cases[index % cases.length];
        const start = performance.now();
        const range = document.createRange();
        range.setStart(from, startOffset);
        range.setEnd(to, endOffset);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        await new Promise(requestAnimationFrame);
        const actual = selection.getRangeAt(0);
        if (actual.startContainer !== from || actual.startOffset !== startOffset ||
            actual.endContainer !== to || actual.endOffset !== endOffset || selection.toString() !== text) {
            throw Error("Selection moved to the wrong occurrence or offsets");
        }
        samples.push(performance.now() - start);
    }
    return samples.sort((a,b) => a-b)[28];
})
