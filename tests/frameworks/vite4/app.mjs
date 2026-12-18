import assert from "node:assert/strict"
import {build, transformWithEsbuild, createServer} from "vite"

const r = await transformWithEsbuild("const a:number=42; console.log(a)", "demo.ts", {})
assert(r.code.includes("42") && !r.code.includes(":number"))
const config = {configFile:false, root:process.cwd(), logLevel:"error"}
const result = await build({...config, build:{write:false, rollupOptions:{input:"demo.js"}}})
assert(result.output[0].code.includes("Gelato Vite 42"))
const s = await createServer({...config,
  server:{hmr:false, host:"127.0.0.1", port:0}, optimizeDeps:{disabled:true}})
try {
  await s.listen()
  const res = await fetch("http://127.0.0.1:"+s.httpServer.address().port+"/demo.js")
  assert.equal(res.status, 200)
  assert((await res.text()).includes('"/lib.js"'))
  assert((await s.transformRequest("/demo.js")).code.includes('"/lib.js"'))
  console.log("transform build serve")
} finally {
  await s.close()
}
