// Sample the dedicated worker isolate's V8 heap, embedder heap and external backing stores.
export async function workerMemory(browser) {
  const session = await browser.newBrowserCDPSession();
  const {targetInfos} = await session.send("Target.getTargets");
  const target = targetInfos.find((entry) => entry.type === "worker" && entry.url.endsWith("/scenario.js"));
  if (!target) throw new Error("Dedicated search worker was not found");
  const {sessionId} = await session.send("Target.attachToTarget", {targetId:target.targetId,flatten:false});
  let sequence = 0;
  const pending = new Map();
  session.on("Target.receivedMessageFromTarget", (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  });
  async function sample() {
    const id = ++sequence;
    const response = new Promise((resolve)=> pending.set(id,resolve));
    await session.send("Target.sendMessageToTarget",{sessionId,message:JSON.stringify({id,method:"Runtime.getHeapUsage"})});
    const {result, error} = await response;
    if (error) throw new Error(error.message);
    return result;
  }
  return async (action) => {
    const initial = await sample();
    let peak = initial.usedSize + initial.backingStorageSize + initial.embedderHeapUsedSize;
    let samples=1;
    let running=true;
    const sampling = (async () => {
      while (running) {
        const value=await sample();
        peak=Math.max(peak,value.usedSize+value.backingStorageSize+value.embedderHeapUsedSize);
        samples++;
        await new Promise((resolve)=>setTimeout(resolve,25));
      }
    })();
    let result;
    try {result=await action();}
    finally {running=false;await sampling;}
    return {...result,workerV8PeakBytes:peak,workerMemorySamples:samples};
  };
}
