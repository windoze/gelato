"""Regression tests for Web and Node APIs required by the CLI tools."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

BINARY = Path(sys.argv.pop(1)).resolve()


class RuntimeTests(unittest.TestCase):
    def run_js(self, source, *, files=None, expected="ok", code=0):
        with tempfile.TemporaryDirectory(prefix="gelato cli ") as folder:
            root = Path(folder)
            for name, contents in (files or {}).items():
                f = root / name
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_text(textwrap.dedent(contents))
            (root / "test.mjs").write_text(
                'import assert from "node:assert/strict"\n' + textwrap.dedent(source)
            )
            r = subprocess.run([BINARY, "test.mjs"], env=dict(os.environ, PATH=""), cwd=folder,
                               capture_output=True, text=True, timeout=20)
            self.assertEqual(r.returncode, code, r.stderr + r.stdout)
            self.assertEqual(r.stdout.strip(), expected, r.stderr)

    def test_inspector_sessions(self):
        self.run_js("""
            import inspector from "node:inspector"
            import {Session} from "node:inspector/promises"
            const session = new inspector.Session()
            assert.equal(inspector.url(), undefined)
            assert.throws(() => session.post("Runtime.enable"), {code:"ERR_INSPECTOR_NOT_CONNECTED"})
            session.connect()
            assert.throws(() => session.connect(), {code:"ERR_INSPECTOR_ALREADY_CONNECTED"})
            const result = await new Promise((resolve, reject) => {
              session.post("Runtime.evaluate", {expression:"21 * 2"}, (error, reply) =>
                error ? reject(error) : resolve(reply.result.value))
            })
            assert.equal(result, 42)
            const pending = new Promise(resolve => session.post("Runtime.enable", resolve))
            session.disconnect()
            assert.equal((await pending).code, "ERR_INSPECTOR_CLOSED")
            const next = new Session()
            next.connect()
            const messages = []
            next.on("inspectorNotification", msg => messages.push(msg.method))
            let context
            next.on("Runtime.executionContextCreated", msg => context = msg.params.context)
            await next.post("Runtime.enable")
            assert(messages.includes("Runtime.executionContextCreated"))
            assert(context.id > 0)
            await assert.rejects(next.post("Unknown.noSuchMethod"), {code:"ERR_INSPECTOR_COMMAND"})
            const values = await Promise.all(Array.from({length:80}, (_, i) =>
              next.post("Runtime.evaluate", {expression:String(i)})))
            assert(values.every((v, i) => v.result.value === i))
            next.disconnect()
            next.disconnect()
            console.log("ok")
        """)

    def test_inspector_precise_coverage(self):
        self.run_js("""
            import {Session} from "node:inspector/promises"
            import {Script} from "node:vm"
            import {pathToFileURL} from "node:url"
            const session = new Session()
            session.connect()
            const scripts = new Map()
            session.on("Debugger.scriptParsed", ({params}) => scripts.set(params.url, params.scriptId))
            await session.post("Debugger.enable")
            await session.post("Profiler.enable")
            await session.post("Profiler.startPreciseCoverage", {callCount:true, detailed:true})
            const filename = process.cwd() + "/测试 #1.js"
            const call = new Script("(function used(){})", {filename}).runInThisContext()
            call()
            call()
            async function hits() {
              const {result} = await session.post("Profiler.takePreciseCoverage")
              const script = result.find(item => item.url === pathToFileURL(filename).href)
              return script?.functions.find(f => f.functionName === "used")?.ranges[0].count ?? 0
            }
            assert.equal(await hits(), 2)
            const scriptId = scripts.get(pathToFileURL(filename).href)
            assert(scriptId)
            const source = await session.post("Debugger.getScriptSource", {scriptId})
            assert.equal(source.scriptSource, "(function used(){})")
            assert.equal(await hits(), 0)
            call()
            assert.equal(await hits(), 1)
            await session.post("Profiler.stopPreciseCoverage")
            await session.post("Profiler.disable")
            await session.post("Debugger.disable")
            session.disconnect()
            console.log("ok")
        """)

    def test_module_metadata_and_vm_global(self):
        self.run_js("""
            import vm from "node:vm"
            import {createRequire} from "node:module"
            import {fileURLToPath, pathToFileURL} from "node:url"
            import metadata from "./child.mjs"
            assert.equal(import.meta.main, true)
            assert.equal(metadata.main, false)
            assert.equal(import.meta.filename, fileURLToPath(import.meta.url))
            assert.equal(import.meta.dirname, process.cwd())
            assert.equal(import.meta.resolve("./child.mjs"), metadata.url)
            assert.equal(metadata.resolve("fs"), "node:fs")
            const require = createRequire(import.meta.url)
            assert.equal(require.extensions, require("node:module")._extensions)
            require.extensions[".css"] = (m, file) => {m.exports = pathToFileURL(file).href}
            assert.equal(require("./a.css"), import.meta.resolve("./a.css"))
            const global = vm.createContext(vm.constants.DONT_CONTEXTIFY)
            global.data = 3
            assert(vm.isContext(global))
            assert.equal(vm.runInContext("globalThis", global), global)
            assert.equal(vm.runInContext("data += 4", global), 7)
            assert.equal(global.data, 7)
            assert.notEqual(global.Array, Array)
            console.log("ok")
        """, files={"child.mjs": "export default import.meta", "a.css": "body {}"})

    def test_repeated_http_url_isolation(self):
        self.run_js("""
            const text = "http://example.org/plain"
            const a = new URL(text), b = new URL(text)
            a.searchParams.append("q", "a")
            b.pathname = "/b"
            assert.equal(a.href, text+"?q=a")
            assert.equal(b.href, "http://example.org/b")
            assert.equal(b.searchParams.get("q"), null)
            assert.equal(new URL(text).href, text)
            assert.equal(new URL("/plain","http://other.test").host,"other.test")
            assert.throws(() => new URL(text, "not a base"))
            console.log("ok")
        """)

    def test_web_encoding_and_file(self):
        self.run_js("""
            import {isAscii, isUtf8, File} from "node:buffer"
            import web from "node:stream/web"
            assert.equal(web.ReadableStream, ReadableStream)
            assert.equal(web.TextDecoderStream, TextDecoderStream)
            const dst = new Uint8Array(6)
            const enc = new TextEncoder()
            assert.equal(typeof globalThis.__scoopEncodeUtf8, "undefined")
            assert.equal(typeof globalThis.__scoopDecodeUtf8, "undefined")
            const plain = new TextDecoder()
            assert.equal(plain.decode(enc.encode(String.fromCharCode(0xd800))), "�")
            const bom = Uint8Array.of(1,239,187,191,65,2)
            assert.equal(plain.decode(new DataView(bom.buffer,1,4)), "A")
            assert.equal(new TextDecoder("utf8",{ignoreBOM:true}).decode(bom.subarray(1,5)), "\\uFEFFA")
            const twice = Uint8Array.of(239,187,191,239,187,191)
            for (let i=0; i<=twice.length; i++) {
              const first = plain.decode(twice.subarray(0,i), {stream:true})
              assert.equal(first + plain.decode(twice.subarray(i)), "\\uFEFF")
            }
            assert.equal(plain.decode(Uint8Array.of(0xf0,0x9f)), "�")
            assert.equal(plain.decode(Uint8Array.of(0xe2,0x28,0xa1)), "�(�")
            const shared = new Uint8Array(new SharedArrayBuffer(4))
            shared.set([0,65,66,0])
            assert.equal(plain.decode(shared.subarray(1,3)), "AB")
            assert.deepEqual(enc.encodeInto("a🍨b",dst.subarray(1,5)), {read:1,written:1})
            assert.deepEqual(enc.encodeInto("a🍨b",dst.subarray(1)), {read:3,written:5})
            assert.equal(new TextDecoder().decode(dst.subarray(1)), "a🍨")
            assert(isAscii(dst.subarray(0,2)))
            assert(!isAscii(dst))
            assert(isUtf8(dst))
            assert(!isUtf8(dst.subarray(0,4)))
            const dec = new TextDecoder("utf8",{fatal:true})
            assert.equal(dec.decode(dst.subarray(2,4),{stream:true}),"")
            assert.equal(dec.decode(dst.subarray(4)),"🍨")
            for (const bad of [[0xed,0xa0,0x80],[0xc0,0xaf],[0xf4,0x90,0x80,0x80],[0xe1]]) {
              assert.throws(() => dec.decode(Uint8Array.from(bad)), TypeError)
            }
            const le = new TextDecoder("utf-16le",{fatal:true})
            const u = Uint8Array.of(0xff,0xfe,0x3c,0xd8,0x68,0xdf)
            for (const b of u.subarray(0,5)) assert.equal(le.decode(Uint8Array.of(b), {stream:true}), "")
            assert.equal(le.decode(u.subarray(5)), "🍨")
            assert.equal(new TextDecoder("utf-16be").decode(Uint8Array.of(0,65)), "A")
            assert.equal(new TextDecoder("latin1").decode(Uint8Array.of(0x80)), "€")
            const f = new File(["a", Uint8Array.of(98)],"图片",{lastModified:42})
            assert(f instanceof Blob && f instanceof globalThis.File)
            assert.equal(f.lastModified,42)
            assert.equal(f.name,"图片")
            assert.equal(await f.text(),"ab")
            console.log("ok")
        """)

    def test_clone_and_transfer(self):
        self.run_js("""
            const data = Uint8Array.of(1,2,3)
            const obj = {data, index:new Map([["key", data]])}
            obj.obj = obj
            const transfer = [data.buffer]
            assert.throws(() => structuredClone(()=>{}, {transfer}), {name:"DataCloneError"})
            assert.throws(() => structuredClone(obj, {transfer:transfer.concat(transfer)}), {name:"DataCloneError"})
            assert.equal(data[0],1)
            const copy = structuredClone(obj, {transfer})
            assert.equal(data.byteLength,0)
            assert.equal(copy.data[1],2)
            assert.equal(copy.data,copy.index.get("key"))
            assert.equal(copy,copy.obj)
            console.log("ok")
        """)

    def test_observers_and_diagnostics(self):
        self.run_js("""
            import {performance,PerformanceObserver,PerformanceMeasure} from "node:perf_hooks"
            import {tracingChannel} from "node:diagnostics_channel"
            import {AsyncLocalStorage} from "node:async_hooks"
            import {Agent,globalAgent} from "node:http"
            import https from "node:https"
            performance.mark("a", {startTime:4})
            const delivered = new Promise(resolve => {
              new PerformanceObserver((list, observer) => {
                observer.disconnect()
                resolve(list.getEntries().map(item => item.entryType))
              }).observe({entryTypes:["measure","mark"]})
            })
            performance.mark("b", {startTime:11})
            const m = performance.measure("elapsed","a","b")
            assert(m instanceof PerformanceMeasure)
            assert.equal(m.duration,7)
            assert.deepEqual(await delivered, ["measure","mark"])
            assert.equal(performance.getEntriesByName("elapsed")[0], m)
            performance.clearMarks()
            performance.clearMeasures("elapsed")
            assert.equal(performance.getEntries().length,0)
            const store = new AsyncLocalStorage()
            const trace = tracingChannel("test")
            const seen = []
            const handlers = {start: () => seen.push("start"), end: () => seen.push("end"),
                              asyncEnd: ctx => seen.push(ctx.result), error: ctx => seen.push(ctx.error.message)}
            trace.subscribe(handlers)
            trace.start.bindStore(store, ctx => ctx.name)
            assert.equal(await trace.tracePromise(async () => store.getStore(), {name:"gelato"}), "gelato")
            assert.throws(() => trace.traceSync(() => {throw Error("oops")}), /oops/)
            assert.deepEqual(seen, ["start","end","gelato","start","oops","end"])
            assert.equal(store.getStore(), undefined)
            trace.start.unbindStore(store)
            assert(trace.unsubscribe(handlers))
            assert(!trace.hasSubscribers)
            assert(globalAgent instanceof Agent)
            assert(https.globalAgent instanceof Agent)
            assert.equal(new https.Agent().defaultPort,443)
            assert.equal(new Agent().getName({host:"example", port:80}), "example:80:")
            console.log("ok")
        """)

    def test_event_dispatch(self):
        self.run_js("""
            import {once} from "node:events"
            const target=new EventTarget()
            const ctl=new AbortController()
            assert(ctl.signal instanceof EventTarget)
            const log=[]
            const event=new CustomEvent("select",{cancelable:true,detail:42})
            const listener={handleEvent(e){
              log.push(e.detail)
              assert.equal(e.target,target)
              assert.equal(e.currentTarget,target)
              assert.equal(e.eventPhase,Event.AT_TARGET)
              assert.equal(e.composedPath()[0],target)
              assert.throws(()=>target.dispatchEvent(e),{name:"InvalidStateError"})
              e.preventDefault()
            }}
            target.addEventListener("select",listener,{once:true})
            target.addEventListener("select",listener)
            target.addEventListener("select",()=>ctl.abort(),{once:true})
            target.addEventListener("select",()=>log.push("should be removed"),{signal:ctl.signal})
            const wait=once(target,"select")
            assert.equal(target.dispatchEvent(event),false)
            assert.equal((await wait)[0],event)
            assert.equal(event.currentTarget,null)
            assert.equal(event.target,target)
            assert.equal(target.dispatchEvent(new Event("select")),true)
            assert.deepEqual(log,[42])
            target.addEventListener("x",e=>{e.preventDefault();e.stopImmediatePropagation()},{passive:true})
            target.addEventListener("x",()=>log.push(0))
            assert(target.dispatchEvent(new Event("x",{cancelable:true})))
            assert.deepEqual(log,[42])
            console.log("ok")
        """)

    def test_natural_exit(self):
        self.run_js("""
            let count=0
            process.exitCode=7
            process.on("beforeExit", code=>{
              console.log("before",code)
              if(!count++)setTimeout(()=>{process.exitCode=3},5)
            })
            process.on("exit",code=>console.log("exit",code))
        """, expected="before 7\nbefore 3\nexit 3", code=3)

    def test_signals(self):
        self.run_js("""
            assert.equal(process.kill(process.pid,0),true)
            assert.throws(()=>process.kill(2147483647,0),{code:"ESRCH"})
            const timeout=setTimeout(()=>{throw Error("signal timeout")},2000)
            process.once("SIGUSR1",(name,number)=>{
              clearTimeout(timeout)
              assert.equal(name,"SIGUSR1")
              assert(number>0)
              console.log("ok")
            })
            process.kill(process.pid,"SIGUSR1")
        """)

    def test_spawn_error(self):
        self.run_js("""
            import {spawn} from "node:child_process"
            const child=spawn("not-an-executable-in-empty-path")
            const log=[]
            child.on("error",e=>log.push(e.code))
            child.stdout.on("end",()=>log.push("out"))
            child.stderr.on("end",()=>log.push("err"))
            child.on("exit",()=>log.push("exit"))
            child.on("close",code=>{
              assert.equal(code,-2)
              assert.deepEqual(log,["ENOENT","out","err"])
              console.log("ok")
            })
        """)

    def test_fork(self):
        self.run_js("""
            import {fork} from "node:child_process"
            import {once} from "node:events"
            for(const mode of ["json","advanced"]){
              const child=fork("./echo.mjs",["arg"],{serialization:mode,silent:true})
              const result=once(child,"message")
              const closed=once(child,"close")
              const data={value:"x".repeat(300000)}
              if(mode==="advanced"){data.self=data;data.num=12n}
              child.send(data)
              const [msg]=await result
              assert.equal(msg.value,data.value)
              if(mode==="advanced"){assert.equal(msg.self,msg);assert.equal(msg.num,12n)}
              assert.equal(msg.arg,"arg")
              assert.equal((await closed)[0],0)
              assert.equal(child.connected,false)
              assert.throws(()=>process.kill(child.pid,0),{code:"ESRCH"})
            }
            console.log("ok")
        """, files={"echo.mjs": """
            process.on("message",data=>{
              data.arg=process.argv[2]
              process.send(data,()=>process.disconnect())
            })
        """})

    def test_vm_console(self):
        self.run_js("""
            import vm from "node:vm"
            import {Console} from "node:console"
            const box=vm.createContext({n:4})
            assert(vm.isContext(box))
            assert.throws(()=>new vm.Script("const a ="),SyntaxError)
            const script=new vm.Script("n+=2; n",{filename:"increment.js"})
            assert.equal(script.runInContext(box),6)
            assert.equal(script.runInContext(box),8)
            assert.equal(box.n,8)
            assert.equal(vm.runInNewContext("typeof process"),"undefined")
            assert.equal(vm.runInThisContext("process.pid"),process.pid)
            assert(process.memoryUsage().heapUsed>0)
            assert(process.memoryUsage.rss()>0)
            let output=""
            const logger = new Console({write(s){output+=s}})
            logger.log("count %d",box.n)
            assert.equal(output,"count 8\\n")
            console.log("ok")
        """)

    def test_sync_io(self):
        self.run_js("""
            import fs,{readFileSync} from "node:fs"
            import {syncBuiltinESMExports} from "node:module"
            const fd=fs.openSync("test","w+")
            assert.equal(fs.writeSync(fd,"甲",undefined,"utf8"),3)
            assert.equal(fs.writeSync(fd,Buffer.from("xy"),1,1,4),1)
            assert.equal(fs.writeSync(fd,new Uint8Array([97])),1)
            fs.closeSync(fd)
            assert.equal(readFileSync("test","utf8"),"甲ay")
            assert(fs.statfsSync(".",{bigint:true}).bsize>0n)
            fs.readFileSync=()=>12
            syncBuiltinESMExports()
            assert.equal(readFileSync("test"),12)
            console.log("ok")
        """)

    def test_extensionless(self):
        self.run_js("""
            import {execFileSync} from "node:child_process"
            for(const dir of ["tool","esm"]){
              assert.equal(execFileSync(process.execPath,["node_modules/"+dir+"/bin/start"],
                                        {encoding:"utf8"}).trim(),"42")
            }
            console.log("ok")
        """, files={
            "package.json": '{"type":"module"}',
            "node_modules/tool/package.json": '{}',
            "node_modules/tool/bin/start": '#!/usr/bin/env node\nconsole.log(require("../value.cjs"))',
            "node_modules/tool/value.cjs": 'module.exports=42',
            "node_modules/esm/package.json": '{"type":"module"}',
            "node_modules/esm/bin/start": 'import {log} from "node:console";log(42)',
        })

    def test_timer_hook(self):
        self.run_js("""
            import {createHook,executionAsyncId,AsyncLocalStorage} from "node:async_hooks"
            const local=new AsyncLocalStorage(), seen=[]
            let timer
            const hook=createHook({
              init(id,type){if(type==="Timeout"){timer=id;seen.push("init")}},
              before(id){if(id===timer)seen.push("before")},
              after(id){if(id===timer)seen.push("after")},
              destroy(id){if(id===timer)seen.push("destroy")}
            }).enable()
            await new Promise(resolve=>local.run(42,()=>setTimeout(()=>{
              assert.equal(local.getStore(),42)
              assert.equal(executionAsyncId(),timer)
              resolve()
            },2)))
            hook.disable()
            assert.deepEqual(seen,["init","before","after","destroy"])
            assert.equal(local.getStore(),undefined)
            console.log("ok")
        """)

    def test_gzip(self):
        self.run_js("""
            import {Readable,Writable} from "node:stream"
            import {pipeline} from "node:stream/promises"
            import {createGzip,createGunzip} from "node:zlib"
            const parts=Array.from({length:12},(_,i)=>Buffer.alloc(65536,i))
            const output=[]
            await pipeline(Readable.from(parts),createGzip(),createGunzip(),
              new Writable({write(chunk,encoding,cb){output.push(chunk);setTimeout(cb,1)}}))
            assert(Buffer.concat(output).equals(Buffer.concat(parts)))
            console.log("ok")
        """)

    def test_worker_stdio(self):
        self.run_js("""
            import {Worker} from "node:worker_threads"
            import {once} from "node:events"
            const worker=new Worker('process.stdout.write(process.env.FLAG);process.stderr.write("err")',
              {eval:true,stdout:true,stderr:true,env:{FLAG:"out"}})
            const data=[]
            worker.stdout.on("data",b=>data.push(b.toString()))
            worker.stderr.on("data",b=>data.push(b.toString()))
            const streams=Promise.all([once(worker.stdout,"end"),once(worker.stderr,"end")])
            assert.equal((await once(worker,"exit"))[0],0)
            await streams
            assert.deepEqual(data,["out","err"])
            console.log("ok")
        """)


if __name__ == "__main__":
    unittest.main()
