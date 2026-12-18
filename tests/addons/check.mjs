import assert from "node:assert/strict"
import { Worker } from "node:worker_threads"
import { once } from "node:events"
import addon from "./fixture.node"

assert.equal(process.versions.napi, "10")
assert.strictEqual(addon, require("./fixture"))
const filename = require.resolve("./fixture")
assert.strictEqual(require.cache[filename].exports, addon)
assert(Buffer.isBuffer(addon.bytes))
assert.equal(addon.bytes[0], 42)
assert.equal(await addon.later(), "1.51.0")
const other = { exports: {} }
process.dlopen(other, filename)
assert.notStrictEqual(other.exports, addon)
assert.equal(await other.exports.later(), "1.51.0")
const bad = [["unsupported", /Unsupported Node-API version/],
             ["legacy", /Missing Node-API entry/], ["broken", /./]]
for (const [file, pattern] of bad) {
  const id = require.resolve("./" + file + ".node")
  for (let i = 0; i < 2; i++) {
    assert.throws(() => require(id), pattern)
    assert.equal(require.cache[id], undefined)
  }
}

await new Promise(resolve => {
  let calls = 0
  addon.start(() => { if (++calls === 6) resolve() })
})
const worker = new Worker(
  "const {parentPort,workerData}=require('node:worker_threads');" +
  "const a=require(workerData);a.later().then(v=>{parentPort.postMessage(v);parentPort.close()})",
  {eval:true, workerData:filename})
const done = once(worker, "exit")
assert.equal((await once(worker, "message"))[0], "1.51.0")
assert.deepEqual(await done, [0])
console.log("Node-API, libuv, threads, cache and ABI errors OK")
