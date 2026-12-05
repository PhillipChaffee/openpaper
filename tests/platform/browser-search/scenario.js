// Exercise indexing and lookups in a dedicated worker while the reader remains responsive.
async function seed() {
    const module = await import("./store.js");
    const library = "library:11111111-1111-4111-8111-111111111111";
    const index = await module.openSearch(library);
    const doc = (n, body) => JSON.stringify({
      item: "item:11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0"),
      revision: "55".repeat(32), title: "library item " + n, body,
      notes: [{annotation:"annotation:11111111-1111-4111-8111-111111111111",text:"שלום עולם"}], archived: n % 2 === 0,
    });
    const size = 10000;
    let generation = await index.generation();
    const start = performance.now();
    let maxBatchMs = 0;
    for (let first = 0; first < size; first += 100) {
      const documents = Array.from({length:100}, (_, i) => {
        const n = first + i;
        const paragraph = " A retained article includes evidence, dates, names and punctuation. القراءة باللغة العربية. 日本語の記事を読む。 ";
        return doc(n, "😀 Cafe\u0301 — 東京 مرحبا " + (n % 499 === 0 ? "needle" : "ordinary") + paragraph.repeat(4 + n % 17));
      });
      const batchStart = performance.now();
      generation = await index.indexRevision({expected:generation,rebuild:first===0,documents,deleted:[]});
      maxBatchMs = Math.max(maxBatchMs, performance.now() - batchStart);
    }
    const buildMs = performance.now() - start;
    index.close();
    globalThis.searchProof = { module, library, doc };
    return { buildMs, maxBatchMs, size, storageBytes: (await navigator.storage.estimate()).usage };
}

async function offline() {
    const {module,library,doc} = globalThis.searchProof;
    const index = await module.openSearch(library);
    const search = (text, field, limit, rest = {}) => index.query({text,field,limit,...rest});
    const start = performance.now();
    const first = await search('needle "café 東京"', "body", 1, {archived:true});
    const second = await search('needle "café 東京"', "body", 1, {archived:true,cursor:first.next});
    const queryMs = performance.now() - start;
    const firstHit = JSON.parse(first.hits[0]);
    const secondHit = JSON.parse(second.hits[0]);
    const hostileStart = performance.now();
    const hostile = await search("ordinary absent NEAR", "any", 100);
    if (hostile.hits.length) throw Error("unexpected literal match");
    const hostileMs = performance.now() - hostileStart;
    let rejected = false;
    try {await search("x ".repeat(1000), "any", 100);} catch {rejected = true;}
    if (!rejected) throw Error("oversized query accepted");
    const notes = await search('"שלום עולם"', "note", 2);
    let version = await index.generation();
    await index.indexRevision({expected:version,rebuild:false,documents:[doc(0,"replacement")],deleted:[secondHit.item]});
    let staleCursorRejected = false;
    try {await search('needle "café 東京"', "body", 1, {archived:true,cursor:first.next});}
    catch {staleCursorRejected=true;}
    let staleBatchRejected = false;
    try {await index.indexRevision({expected:version,rebuild:true,documents:[],deleted:[]});}
    catch {staleBatchRejected=true;}
    const updated = await search("replacement","body",1);
    const next = await search('needle "café 東京"', "body",1,{archived:true});
    version = await index.generation();
    await index.indexRevision({expected:version,rebuild:true,documents:[doc(0,"recovered")],deleted:[]});
    const recovered = await search("recovered","body",10);
    const obsolete = await search("東京","body",10);
    index.close();
    return { firstHit,secondHit,queryMs,hostileMs,notes:JSON.parse(notes.hits[0]),staleCursorRejected,staleBatchRejected, updated:updated.hits.length,
      nextItem:JSON.parse(next.hits[0]).item,recovered:recovered.hits.length,obsolete:obsolete.hits.length };
}

self.onmessage = async ({ data }) => {
  try {
    const result = data === "seed" ? await seed() : await offline();
    self.postMessage({result});
  } catch (error) {
    self.postMessage({error:String(error)});
  }
};
