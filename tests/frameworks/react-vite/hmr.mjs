// Run without a browser in the platform matrix. The browser test additionally
// verifies that Fast Refresh keeps component state across the same edit.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
const base = readFileSync(".address", "utf8")

async function load(url) {
  const res = await fetch(new URL(url, base), {headers: {accept: url === "/" ? "text/html" : "*/*"}})
  const text = await res.text()
  if (res.status !== 200) throw Error(url+" returned "+res.status+" "+text.slice(0,200))
  return text
}
assert((await load("/")).includes("/@vite/client"))
const ext = existsSync("App.tsx") ? ".tsx" : ".jsx"
const component = "App" + ext
const main = await load("/main" + ext)
const app = await load("/" + component)
assert(app.includes("Scoops"))
assert(app.includes("import.meta.hot"))
const deps = [...(main + app).matchAll(/["'](\/node_modules\/\.vite\/deps\/[^"']+\.js\?v=[^"']+)["']/g)]
assert(deps.length > 0)
for (const url of new Set(deps.map(m=>m[1]))) assert((await load(url)).length>0)

async function update(before,after) {
  const stamp = await new Promise((resolve,reject)=>{
    const socket = new WebSocket(base.replace(/^http/,"ws")+"/","vite-hmr")
    let updated
    const timer = setTimeout(()=>{socket.close();reject(Error("No Vite HMR update or close"))},12000)
    socket.onmessage = ({data})=>{
      const msg=JSON.parse(data)
      if(msg.type==="connected"){
        const file=readFileSync(component,"utf8")
        assert(file.includes(before))
        writeFileSync(component,file.replace(before,after))
      } else if(msg.type==="update"){
        const change=msg.updates.find(u=>u.type==="js-update"&&u.path==="/"+component)
        if(change){
          updated=change.timestamp
          socket.close()
        }
      } else if(msg.type==="error"||msg.type==="full-reload"){
        socket.close()
        reject(Error("Unexpected update "+msg.type))
      }
    }
    socket.onerror = ()=>{clearTimeout(timer);reject(Error("HMR connection failed"))}
    socket.onclose = ()=>{
      clearTimeout(timer)
      if(updated)resolve(updated)
      else reject(Error("Vite disconnected before sending an update"))
    }
  })
  assert((await load("/"+component+"?t="+stamp)).includes(after))
}
await update("Scoops","Gelato")
// Chokidar coalesces changes to the same path for 50 ms. Exercise two
// separate edits, each of which must produce a fresh WebSocket update.
await new Promise(resolve=>setTimeout(resolve,100))
await update("Gelato","Scoops")
console.log("React optimization, HMR and reconnection OK")
