"""所有测试针对独立可执行文件，网络只使用 loopback。"""

import os
import sys
import subprocess
import tempfile
import unittest
from pathlib import Path
from textwrap import dedent

BINARY = Path(sys.argv.pop(1)).resolve()


class AsyncTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="gelato async 中文 ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def run_js(self, source, expected="ok"):
        (self.root / "test.mjs").write_text(
            'import assert from "node:assert/strict"\n' + dedent(source)
        )
        proc = subprocess.run(
            [BINARY, "test.mjs"],
            capture_output=True,
            timeout=12,
            cwd=self.root,
            env=dict(os.environ, PATH="", GELATO_NO_CACHE="1"),
            encoding="utf-8",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertEqual(proc.stdout.strip(), expected, proc.stderr)

    def test_async_files(self):
        self.run_js("""
            import fs from 'node:fs/promises'
            const f=await fs.open("data","w+")
            await f.write("hello")
            await f.write("A",1)
            const b=Buffer.alloc(5)
            const {bytesRead}=await f.read(b,0,b.length,0)
            assert.equal(b.toString(),"hAllo")
            assert.equal(bytesRead,5)
            await f.close()
            await Promise.all(Array.from({length:40},(_,i)=>fs.writeFile(String(i),String(i))))
            assert.equal((await fs.readdir(".")).length,42)
            await assert.rejects(fs.readFile("missing"),{code:"ENOENT"})
            console.log("ok")
        """)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "需要 POSIX FIFO")
    def test_blocked_disk_keeps_timers_alive(self):
        os.mkfifo(self.root / "fifo")
        self.run_js("""
            import {readFile,writeFile} from 'fs'
            const value=new Promise((resolve,reject)=>readFile("fifo","utf8",(err,x)=>err?reject(err):resolve(x)))
            setTimeout(()=>writeFile("fifo","ok",e=>{if(e)throw e}),35)
            console.log(await value)
        """)

    def test_stream_range(self):
        self.run_js("""
            import fs from 'node:fs'
            import {pipeline} from 'node:stream/promises'
            const input=Buffer.alloc(100000,13)
            input[2]=21;input[80000]=42
            await fs.promises.writeFile("src",input)
            await pipeline(
                fs.createReadStream("src",{start:2,end:80000,highWaterMark:4000}),
                fs.createWriteStream("dst"))
            const out=await fs.promises.readFile("dst")
            assert.equal(out.length,79999)
            assert.equal(out[0],21)
            assert.equal(out.at(-1),42)
            console.log("ok")
        """)

    def test_address_and_bind_error(self):
        self.run_js("""
            import net from "node:net"
            import {once} from "node:events"
            assert.deepEqual(["::1","foo:bar","::ffff:192.168.1.1","0.0.0.0","256.0.0.1"].map(net.isIP),[6,0,6,4,0])
            const a=net.createServer().listen(0,"127.0.0.1")
            await once(a,"listening")
            const b=net.createServer().listen(a.address().port,"127.0.0.1")
            const [error]=await once(b,"error")
            assert.equal(error.code,"EADDRINUSE")
            a.close()
            await once(a,"close")
            console.log("ok")
        """)

    def test_net(self):
        self.run_js("""
            import net from 'net'
            import {once} from 'events'
            const server=net.createServer(socket=>socket.pipe(socket)).listen(0,"127.0.0.1")
            await once(server,"listening")
            const socket=net.connect(server.address().port,"127.0.0.1")
            const data=Buffer.alloc(512*1024,42)
            socket.end(data)
            const parts=[]
            for await(const chunk of socket)parts.push(chunk)
            assert(Buffer.concat(parts).equals(data))
            server.close()
            await once(server,"close")
            console.log("ok")
        """)

    def test_http_writes_and_keep_alive(self):
        self.run_js(r"""
            import http from "node:http"
            import net from "node:net"
            import {once} from "node:events"
            const completions = []
            const server = http.createServer((req, res) => {
              const path = req.url
              res.on("finish", () => completions.push(path))
              if (path === "/fixed") {
                res.setHeader("content-length", "4")
                res.end("🍨")
              } else if (path === "/head") {
                res.setHeader("content-length", "4")
                res.end("omit")
              } else if (path === "/flush") {
                res.writeHead(200, {"content-length": "2"})
                res.write("")
                res.end("ok")
              } else if (path === "/empty") {
                res.statusCode = 204
                res.end()
              } else if (path === "/large") {
                res.setHeader("content-length", "32768")
                res.end("z".repeat(32768))
              } else {
                res.write("a")
                res.end("b")
              }
            }).listen(0,"127.0.0.1")
            await once(server,"listening")
            const socket = net.connect(server.address().port,"127.0.0.1")
            await once(socket,"connect")
            const paths = ["/fixed","/head","/flush","/empty","/large","/chunks"]
            const req = paths.map((path,i) =>
              (path === "/head" ? "HEAD" : "GET")+" "+path+" HTTP/1.1\r\nHost: localhost\r\n"+
              (i === paths.length-1 ? "Connection: close\r\n" : "")+"\r\n").join("")
            const writes = []
            socket.write(req.slice(0,10), () => writes.push(1))
            socket.write(Buffer.alloc(0), () => writes.push(2))
            socket.write(req.slice(10), () => writes.push(3))
            const parts = []
            for await (const chunk of socket) parts.push(chunk)
            const responses = Buffer.concat(parts).toString().split("HTTP/1.1 ").slice(1)
            assert.deepEqual(writes, [1,2,3])
            assert.deepEqual(completions, paths)
            assert.deepEqual(responses.map(r => r.slice(r.indexOf("\r\n\r\n")+4)),
              ["🍨", "", "ok", "", "z".repeat(32768), "1\r\na\r\n1\r\nb\r\n0\r\n\r\n"])
            server.close()
            await once(server,"close")
            console.log("ok")
        """)

    def test_tls(self):
        subprocess.run(
            [
                "openssl",
                "req",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-x509",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
                "-addext",
                "subjectAltName=DNS:localhost",
                "-addext",
                "basicConstraints=critical,CA:FALSE",
                "-keyout",
                "key.pem",
                "-out",
                "cert.pem",
            ],
            cwd=self.root,
            check=True,
            capture_output=True,
        )
        self.run_js("""
            import tls from 'node:tls'
            import fs from 'node:fs'
            import {once} from 'events'
            const cert=fs.readFileSync("cert.pem"),key=fs.readFileSync("key.pem")
            const server=tls.createServer({cert,key,ALPNProtocols:["h2"]},s=>s.on("data",x=>s.end(x))).listen(0,"127.0.0.1")
            await once(server,"listening")
            const opts={host:"127.0.0.1",port:server.address().port,servername:"localhost",ALPNProtocols:["h2"]}
            const bad=tls.connect(opts)
            await once(bad,"error")
            const s=tls.connect({...opts,ca:cert})
            await once(s,"secureConnect")
            assert(s.authorized)
            assert.equal(s.alpnProtocol,"h2")
            assert(s.getPeerCertificate().raw.length>0)
            s.write("ok")
            let text=""
            for await(const chunk of s)text+=chunk.toString()
            server.close()
            console.log(text)
        """)

    def test_child(self):
        self.run_js("""
            import {spawn,execFile,exec} from "node:child_process"
            import {once} from "events"
            import {promisify} from "util"
            const c=spawn(process.execPath,["-e",'process.stdin.pipe(process.stdout);process.stderr.write("e")'])
            let data="",err=""
            c.stdout.on("data",x=>data+=x);c.stderr.on("data",x=>err+=x)
            setTimeout(()=>c.stdin.end("hello"),25)
            const [status]=await once(c,"close")
            assert.equal(status,0);assert.equal(data,"hello");assert.equal(err,"e")
            const result=await promisify(execFile)(process.execPath,["-p","3+4"])
            assert.equal(result.stdout,"7\\n")
            assert.equal((await promisify(exec)("echo test")).stdout,"test\\n")
            const child=spawn(process.execPath,["-e","setTimeout(()=>{},50000)"])
            setTimeout(()=>child.kill(),40)
            assert.deepEqual(await once(child,"close"),[null,"SIGTERM"])
            console.log("ok")
        """)

    def test_worker_data_and_transfer(self):
        self.run_js("""
            import {Worker,MessageChannel,isMainThread} from 'worker_threads'
            import {once} from 'events'
            assert(isMainThread)
            const worker=new Worker(`
              const {parentPort,workerData,threadId,isMainThread}=require("worker_threads")
              parentPort.once("message",input=> {
                parentPort.postMessage({input,workerData,threadId,isMainThread,pid:process.pid})
                parentPort.close()
              })
            `, {eval:true, workerData:new Map([["value",42n]])})
            const msg=once(worker,"message"),exit=once(worker,"exit")
            const bytes=new Uint8Array([3,7,11])
            const data={bytes};data.self=data
            worker.postMessage(data,[bytes.buffer])
            assert.equal(bytes.byteLength,0)
            const [out]=await msg
            assert.equal(out.pid,process.pid)
            assert(!out.isMainThread && out.threadId>0)
            assert.equal(out.workerData.get("value"),42n)
            assert.equal(out.input.self,out.input)
            assert.equal(out.input.bytes[2],11)
            assert.deepEqual(await exit,[0])
            const {port1,port2}=new MessageChannel()
            port1.postMessage({ok:true})
            assert.deepEqual(await once(port2,"message"),[{ok:true}])
            port1.close();port2.close()
            console.log("ok")
        """)

    def test_worker_typescript(self):
        (self.root / "child.ts").write_text("""
            import {parentPort,workerData} from "node:worker_threads"
            import {readFile} from "node:fs/promises"
            const msg: string = await readFile(workerData, "utf8")
            parentPort.postMessage(msg)
        """)
        (self.root / "value.txt").write_text("ok")
        self.run_js("""
            import {Worker} from 'node:worker_threads'
            import {once} from 'events'
            const w=new Worker(new URL('./child.ts',import.meta.url),{workerData:'value.txt'})
            const result=once(w,"message"),exit=once(w,"exit")
            console.log((await result)[0])
            assert.deepEqual(await exit,[0])
        """)

    def test_worker_lifecycle(self):
        self.run_js("""
            import {Worker} from 'worker_threads'
            import {once} from 'events'
            const exit=new Worker("process.exit(7)",{eval:true})
            assert.deepEqual(await once(exit,"exit"),[7])
            const fail=new Worker('throw Error("expected")',{eval:true})
            const error=once(fail,"error"),status=new Promise(r=>fail.on("exit",r))
            assert((await error)[0].message.includes("expected"))
            assert.equal(await status,1)
            const busy=new Worker("while (true) {}",{eval:true})
            await once(busy,"online")
            await new Promise(r=>setTimeout(r,50))
            assert.equal(await busy.terminate(),1)
            console.log("ok")
        """)

    def test_worker_cancel_while_idle_and_during_startup(self):
        self.run_js("""
            import {Worker} from "worker_threads"
            import {once} from "node:events"
            const idle=new Worker("setTimeout(()=>{},50000)",{eval:true})
            await once(idle,"online")
            await new Promise(r=>setTimeout(r,35))
            assert.equal(await idle.terminate(),1)
            const starting=new Worker("while(true){}",{eval:true})
            assert.equal(await starting.terminate(),1)
            console.log("ok")
        """)

    def test_async_context(self):
        self.run_js("""
            import {AsyncLocalStorage} from "async_hooks"
            const local=new AsyncLocalStorage()
            await Promise.all([1,2,3].map(n=>local.run(n,async()=>{
                await new Promise(r=>setTimeout(r,10-n))
                assert.equal(local.getStore(),n)
            })))
            assert.equal(local.getStore(),undefined)
            console.log("ok")
        """)


if __name__ == "__main__":
    unittest.main()
