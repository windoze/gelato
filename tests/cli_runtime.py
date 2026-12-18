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
