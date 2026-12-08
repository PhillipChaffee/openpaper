import {mountLibrary} from './captured-reader.js';

const rpc = (worker, message) => new Promise((resolve, reject) => {
  worker.onmessage = ({data}) => data.error ? reject(Error(data.error)) : resolve(data.result);
  worker.onerror = e => reject(Error(e.message));
  worker.postMessage(message);
});

function endpoint(root, scalar) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const chars = Array.from(walker.currentNode.data);
    if (scalar <= chars.length) return [walker.currentNode, chars.slice(0, scalar).join('').length];
    scalar -= chars.length;
  }
  throw Error('range outside article');
}

async function trial(worker) {
  const start = performance.now();
  const hit = await rpc(worker, 'find');
  const received = performance.now();
  const matched = hit.ranges.find(x => x.field === 'body' && x.range[0] === '2');
  if (JSON.stringify(matched?.range) !== '["2","12"]') throw Error('scalar label');
  const key = {library:'library:11111111-1111-4111-8111-111111111111',item:hit.item};
  mountLibrary([{title:'Search result',key}], async (command, args) => {
    if (command !== 'open_captured_article') throw Error(command);
    const doc = await rpc(worker, {open:args.key.item});
    if (hit.revision !== doc.revision || hit.item !== doc.item) throw Error('identity');
    return {revision:doc.revision,text:doc.body,extraction:'Ready',notes:[['note',['4','8'],'fixture']]};
  });
  const opened = new Promise((resolve,reject) => {
    const observer = new MutationObserver(() => {
      const article = document.querySelector('#captured-text');
      const error = document.querySelector('[role=status]')?.textContent;
      if (article || error) {observer.disconnect(); article ? resolve(article) : reject(Error(error));}
    });
    observer.observe(document.body,{subtree:true,childList:true});
  });
  document.querySelector('li button').click();
  const article = await opened;
  const range = document.createRange();
  range.setStart(...endpoint(article, Number(matched.range[0])));
  range.setEnd(...endpoint(article, Number(matched.range[1])));
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  await new Promise(requestAnimationFrame);
  const actual = selection.getRangeAt(0);
  const prefix = document.createRange();
  prefix.selectNodeContents(article);
  prefix.setEnd(actual.startContainer, actual.startOffset);
  if (!article.contains(actual.commonAncestorContainer) || actual.toString() !== 'Cafe\u0301 — 東京 ' .trimEnd() ||
      Array.from(prefix.toString()).length !== 2 || !actual.intersectsNode(article.querySelector('mark'))) throw Error('DOM selection '+JSON.stringify(actual.toString()));
  const end = performance.now();
  return {queryMs:received-start,hitToSelectionMs:end-received,totalMs:end-start};
}

try {
  const worker = new Worker('./worker.js',{type:'module'});
  const seed = await rpc(worker,'prepare');
  const samples = [];
  for(let i=0;i<31;i++) samples.push(await trial(worker));
  await fetch('/result',{method:'POST',body:JSON.stringify({ua:navigator.userAgent,seed,samples})});
} catch(error) {
  await fetch('/result',{method:'POST',body:JSON.stringify({error:String(error)})});
}
