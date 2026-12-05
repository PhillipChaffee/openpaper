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
    const paragraph = " A retained article includes evidence, dates, names and punctuation. القراءة باللغة العربية. 日本語の記事を読む。 ";
    const article = (n) => doc(n, "😀 Cafe\u0301 — 東京 مرحبا " + (n % 499 === 0 ? "needle" : "ordinary") + paragraph.repeat(4+n%17));
    const size = 10000;
    let generation = await index.generation();
    const start = performance.now();
    let maxBatchMs = 0;
    for (let first = 0; first < size; first += 100) {
      const documents = Array.from({ length: 100 }, (_, i) => article(first + i));
      const batchStart = performance.now();
      generation = await index.indexRevision({expected:generation,rebuild:first===0,documents,deleted:[]});
      maxBatchMs = Math.max(maxBatchMs, performance.now() - batchStart);
    }
    const buildMs = performance.now() - start;
    index.close();
    globalThis.searchProof = { module, library, doc, article, size };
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

async function resources(phase) {
  const {module, library, doc, article, size} = globalThis.searchProof;
  const index = await module.openSearch(library);
  const expected = await index.generation();
  const start = performance.now();
  try {
    if (phase === "atomic") {
      const documents = Array.from({length:size}, (_,i)=> article(i));
      await index.indexRevision({expected,rebuild:true,documents,deleted:[]});
      return {atomicRebuildMs:performance.now()-start, documents:size};
    }
    if (phase === "dense") {
      const dense = doc(size,"denseword ".repeat(65000));
      await index.indexRevision({expected,rebuild:false,documents:[dense],deleted:[]});
      const found = await index.query({text:"denseword",field:"body",limit:1});
      if (!JSON.parse(found.hits[0]).truncated) throw Error("dense passages unchecked");
      return {denseMs:performance.now()-start, tokens:65000};
    }
    const reverse = {text:'"dates evidence"',field:"body",limit:1};
    if (phase === "fullscan") {
      const result = await index.query(reverse);
      if (result.hits.length !== 0 || result.next !== undefined) throw Error("unexpected reversed passage");
      return {allCandidateNoMatchMs: performance.now()-start,candidates:size};
    }
    // Enqueue the read before a write from an independently opened connection.
    const writer = await module.openSearch(library);
    try {
      const scan = index.query(reverse).then(() => "complete", (error)=>String(error));
      await new Promise((resolve)=>setTimeout(resolve,10));
      const writerStart=performance.now();
      await writer.indexRevision({expected,rebuild:false,documents:[article(0)],deleted:[]});
      const writerMs = performance.now()-writerStart;
      return {writerMs,scan:await scan};
    } finally {writer.close();}
  } finally {index.close();}
}

self.onmessage = async ({ data }) => {
  try {
    const result = data === "seed" ? await seed() : data === "offline" ? await offline() : await resources(data);
    self.postMessage({result});
  } catch (error) {
    self.postMessage({error:String(error)});
  }
};
