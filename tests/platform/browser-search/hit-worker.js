// Appended to scenario.js by the benchmark server to reuse its labelled corpus.
let authority, index;
self.onmessage = async ({data}) => {
  try {
    let result;
    if (data === 'prepare') {
      result = await seed();
      authority = JSON.parse(searchProof.article(0));
      index = await searchProof.module.openSearch(searchProof.library);
    } else if (data === 'find') {
      const page = await index.query({text:'needle "café 東京"',field:'body',limit:1,archived:true});
      result = JSON.parse(page.hits[0]);
    } else {
      if (data.open !== authority.item) throw Error('unexpected fixture identity');
      result = authority;
    }
    self.postMessage({result});
  } catch(error) {self.postMessage({error:String(error)});}
};
