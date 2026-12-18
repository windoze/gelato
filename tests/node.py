"""Node 兼容接口的端到端测试，要求被测二进制能独立运行。"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from textwrap import dedent

BINARY = Path(sys.argv.pop(1)).resolve()


class NodeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="gelato node 中文 ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def run_js(self, text, code=0, name="main.mjs"):
        (self.root / name).write_text(dedent(text), encoding="utf-8")
        result = subprocess.run([BINARY, name, "arg"], cwd=self.root, capture_output=True, timeout=12,
                                encoding="utf-8", env=dict(os.environ, PATH="", TOKEN_TEST="hello", GELATO_NO_CACHE="1"))
        self.assertEqual(result.returncode, code, result.stderr + result.stdout)
        return result.stdout.strip()

    def test_builtins(self):
        self.assertEqual(self.run_js("""
            import { builtinModules, isBuiltin, createRequire } from "node:module"
            import assert from "node:assert/strict"
            const load = createRequire(import.meta.url)
            for (const name of builtinModules) {
              const canonical = "node:" + name
              assert(isBuiltin(name) && isBuiltin(canonical))
              assert.equal(load(name), (await import(canonical)).default)
              assert.equal(load(canonical), load(name))
              assert.equal(load.resolve(canonical), canonical)
              assert(load(name))
            }
            console.log("ok")
        """), "ok")

    def test_process(self):
        self.assertEqual(self.run_js("""
            const assert = require("assert/strict")
            const os = require("os")
            const path = require("path")
            assert.equal(process, require("node:process"))
            assert.equal(process.argv[1], __filename)
            assert.equal(process.argv[2], "arg")
            assert.equal(process.cwd(), path.dirname(__filename))
            assert.equal(os.arch(), process.arch)
            assert(os.availableParallelism() >= 1)
            assert(os.tmpdir() && os.homedir() && os.hostname())
            assert(process.pid > 0 && process.hrtime.bigint() >= 0n)
            assert(performance.now() >= 0)
            process.stdout.write(process.env.TOKEN_TEST)
            process.nextTick(()=>process.stdout.write("!"))
            process.exitCode=7
        """, 7, "main.cjs"), "hello!")

    def test_stdio(self):
        body = ("🍨中文" * 20000).encode() + bytes(range(256))
        for script in [
            'process.stdin.pipe(process.stdout)',
            'import fs from "node:fs"; fs.writeFileSync(1,fs.readFileSync(0))',
            'for await(const chunk of process.stdin) process.stdout.write(chunk)',
        ]:
            (self.root / "io.mjs").write_text(script)
            result = subprocess.run([BINARY, "io.mjs"], cwd=self.root, input=body,
                                    capture_output=True, timeout=10, env=dict(os.environ, PATH=""))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, body)

    @unittest.skipUnless(os.name == "posix", "需要支持管道的 select")
    def test_stdin_waits_without_blocking_timers(self):
        import select
        (self.root / "wait.mjs").write_text(dedent("""
            process.stdin.setEncoding("utf8").on("data",s=>process.stdout.write(s))
            setTimeout(()=>process.stdout.write("ready"),10)
        """))
        with subprocess.Popen([BINARY, "wait.mjs"], cwd=self.root, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0,
                              env=dict(os.environ, PATH="")) as child:
            try:
                self.assertTrue(select.select([child.stdout], [], [], 5)[0])
                self.assertEqual(child.stdout.read(5), b"ready")
                body = "抹茶🍨".encode()
                out, err = child.communicate(body, timeout=5)
                self.assertEqual(child.returncode, 0, err)
                self.assertEqual(out, body)
            finally:
                if child.poll() is None:
                    child.kill()

    def test_buffer_and_decoder(self):
        self.run_js("""
            import {Buffer as B} from "node:buffer"
            import assert from "assert/strict"
            import {StringDecoder} from "string_decoder"
            assert.equal(B,Buffer)
            const s="🍨中文"
            const b=B.from(s)
            assert.equal(b.length,10)
            assert(B.isBuffer(b.slice(1)))
            assert(B.concat([b,b]).equals(B.from(s+s)))
            for(const format of ["base64","base64url","hex"])assert(B.from(b.toString(format),format).equals(b))
            const decoder=new StringDecoder()
            assert.equal(decoder.write(b.slice(0,2))+decoder.end(b.slice(2)),s)
            const numbers=B.alloc(12)
            numbers.writeUInt32LE(0x12345678,0)
            numbers.writeDoubleBE(12.25,4)
            assert.equal(numbers.readUInt32BE(0),0x78563412)
            assert.equal(numbers.readDoubleBE(4),12.25)
            numbers.slice(0,2).fill(1)
            assert.equal(numbers[0],1)
            assert.equal(atob(btoa("gelato")),"gelato")
        """)

    def test_fs(self):
        self.run_js("""
            import fs, {existsSync} from "node:fs"
            import fsp from "node:fs/promises"
            import {promisify} from "node:util"
            import assert from "node:assert/strict"
            import {pathToFileURL} from "node:url"
            assert.equal(fs.promises,fsp)
            await fsp.mkdir("folder/a",{recursive:true})
            const p=pathToFileURL("folder/a/汉字.txt")
            await fsp.writeFile(p,"hello")
            fs.appendFileSync(p,"🍨")
            assert.equal(await promisify(fs.readFile)(p,"utf8"),"hello🍨")
            assert.equal(fs.statSync(p).size,9)
            assert(fs.statSync(p).isFile())
            assert((await fsp.readdir("folder",{withFileTypes:true}))[0].isDirectory())
            await fsp.copyFile(p,"copy")
            await fsp.rename("copy","done")
            assert.equal(fs.readFileSync("done").toString(),"hello🍨")
            assert.throws(()=>fs.writeFileSync("done","x",{flag:"wx"}),{code:"EEXIST"})
            await fsp.rm("folder",{recursive:true,force:true})
            assert(!existsSync(p))
            await assert.rejects(fsp.readFile(p), {code:"ENOENT"})
            assert.equal(fs.statSync(p,{throwIfNoEntry:false}),undefined)
        """)

    def test_crypto(self):
        self.run_js("""
            import {randomUUID,randomBytes,createHash,createHmac} from "node:crypto"
            import assert from "node:assert/strict"
            const hash=createHash("sha256").update("a").update("bc").digest("hex")
            assert.equal(hash,"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
            assert.equal(createHmac("sha256","key").update("hello").digest("hex"),
                         "9307b3b915efb5171ff14d8cb55fbcc798c6c0ef1456d66ded1a6aa723a58b7b")
            assert.equal(Buffer.from(await crypto.subtle.digest("SHA-256",Buffer.from("abc"))).toString("hex"),hash)
            assert.match(randomUUID(),/^[a-f0-9-]{36}$/)
            assert.equal(randomBytes(12).length,12)
        """)

    def test_events_timers_and_util(self):
        self.run_js("""
            import assert from "node:assert/strict"
            import Emitter,{once} from "node:events"
            import {setTimeout as wait} from "node:timers/promises"
            import {format,types} from "node:util"
            import qs from "node:querystring"
            const e=new Emitter()
            e.once("abc",()=>{})
            const p=once(e,"abc")
            setImmediate(()=>e.emit("abc",7))
            assert.deepEqual(await p,[7])
            assert.equal(e.listenerCount("abc"),0)
            assert.equal(await wait(1,"done"),"done")
            assert(types.isPromise(p))
            assert.equal(format("%s:%d","ok",42),"ok:42")
            assert.deepEqual(qs.parse("x=1&x=2").x,["1","2"])
            await new Promise(resolve=>{
              let n=0
              const id=setInterval(()=>{if(++n===2){clearInterval(id);resolve()}},1)
            })
        """)

    def test_native_client_helpers(self):
        self.run_js(r"""
            import assert from "node:assert/strict"
            import {pathToFileURL} from "node:url"
            import {setTimeout as sleep} from "node:timers/promises"
            assert(pathToFileURL("\0virtual/example?#").href.endsWith("/%00virtual/example%3F%23"))
            const interval=setInterval(()=>{throw Error("should be unreferenced")},30000)
            assert.equal(interval.unref().hasRef(),false)
            const timer=setTimeout(()=>{throw Error("cancelled")},30000)
            assert.equal(timer.unref().ref().hasRef(),true)
            clearTimeout(+timer)
            sleep(30000,0,{ref:false})
            await new Promise(resolve=>setTimeout(resolve,5).unref().refresh().ref())
        """)

    def test_streams(self):
        self.run_js("""
            import {Readable,Transform,PassThrough} from "stream"
            import {pipeline} from "node:stream/promises"
            import {createReadStream,createWriteStream,readFileSync} from "fs"
            import assert from "node:assert/strict"
            const upper=new Transform({transform(c,e,cb){cb(null,c.toString().toUpperCase())}})
            await pipeline(Readable.from(["one","two"]),upper,new PassThrough(),createWriteStream("out.txt"))
            assert.equal(readFileSync("out.txt","utf8"),"ONETWO")
            const chunks=[]
            for await (const b of createReadStream("out.txt",{highWaterMark:2})) chunks.push(b.toString())
            assert.deepEqual(chunks,["ON","ET","WO"])
            const web=Readable.toWeb(Readable.from([Buffer.from("abc")]))
            assert.equal(await new Response(web).text(),"abc")
            console.log("done")
        """)

    def test_child_process(self):
        self.assertEqual(self.run_js("""
            import {execFileSync,spawnSync} from "child_process"
            import {writeFileSync} from "fs"
            writeFileSync("child.js","console.log(process.argv[2]); process.exitCode=5")
            const result=spawnSync(process.execPath,["child.js","foo"],{encoding:"utf8"})
            console.log(result.status,result.stdout.trim(),execFileSync(process.execPath,["--version"]).toString().trim())
        """), "5 foo gelato 0.1.0")

    def test_http_server_client(self):
        self.assertEqual(self.run_js("""
            import http from "node:http"
            import {once} from "events"
            const server=http.createServer(async(req,res)=>{
              let body=""
              for await (const c of req) body+=c.toString()
              res.writeHead(201,{"x-example":"yes"})
              res.write(req.method+" "+req.url+" ")
              res.end(body)
            }).listen(0,"127.0.0.1")
            await once(server,"listening")
            const req=http.request({hostname:"127.0.0.1",port:server.address().port,path:"/test?q=2",method:"POST"})
            const resp=once(req,"response")
            req.end("hello")
            const [res]=await resp
            let body=""
            for await (const chunk of res)body+=chunk.toString()
            console.log(res.statusCode,res.headers["x-example"],body)
            server.close()
            await once(server,"close")
        """),"201 yes POST /test?q=2 hello")


if __name__=="__main__":
    unittest.main()
