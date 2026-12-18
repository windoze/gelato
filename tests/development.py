"""Exercise development workflows using a standalone executable and no PATH."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from textwrap import dedent

BINARY = Path(sys.argv.pop(1)).resolve()


class DevelopmentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="gelato dev ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.binary = shutil.copy2(BINARY, self.root / "gelato")
        self.env = dict(os.environ, PATH="", GELATO_CACHE_DIR=str(self.root / "cache"))

    def js(self, code):
        (self.root / "test.mjs").write_text('import assert from "node:assert/strict"\n' + dedent(code))
        p = subprocess.run([self.binary, "test.mjs"], cwd=self.root, env=self.env,
                           capture_output=True, timeout=15, text=True)
        self.assertEqual((p.returncode, p.stdout.strip(), p.stderr), (0, "ok", ""))

    def test_url(self):
        self.js("""
            import url from "node:url"
            assert.equal(URL, url.URL)
            assert.equal(require('url').URLSearchParams, URLSearchParams)
            const u=new URL("../a b?q=hello%20there", "https://BÜCHER.de:443/目录/c")
            assert.equal(u.href,"https://xn--bcher-kva.de/a%20b?q=hello%20there")
            assert.equal(u.origin,"https://xn--bcher-kva.de")
            u.protocol="http:"
            u.username="user name";u.password="p@ss"
            u.host="[::1]:8080"; u.pathname="/one/../two words";u.hash="abc def"
            assert.equal(u.href,"http://user%20name:p%40ss@[::1]:8080/two%20words?q=hello%20there#abc%20def")
            u.port="80";u.hostname="EXAMPLE.org"
            assert.equal(u.origin,"http://example.org")
            u.port="70000"
            assert.equal(u.port,"")
            assert.throws(()=>new Request(u),TypeError)
            assert.equal(URL.canParse("/r"),false)
            assert.equal(URL.canParse("/r","https://x.com"),true)
            assert.equal(URL.parse("::"),null)
            assert.equal(URL.parse("x","file:///a/").pathname,"/a/x")
            assert.equal(new URL("data:,Hello").origin,"null")
            assert.throws(()=>{u.href="broken"},TypeError)
            assert.equal(u.hostname,"example.org")
            console.log("ok")
        """)

    def test_search_params(self):
        self.js("""
            const u=new URL("https://a/?z=1&x=two+words&x=3&n")
            const p=u.searchParams
            assert.equal(p.size,4)
            assert.deepEqual(p.getAll('x'),["two words","3"])
            assert.equal(p.get('n'),"")
            assert(p.has('x','3'))
            p.delete('x','3')
            p.append("x","~!*'()");p.sort()
            assert.equal(u.search,"?n=&x=two+words&x=%7E%21*%27%28%29&z=1")
            p.set("x","🍨")
            assert.equal(u.search,"?n=&x=%F0%9F%8D%A8&z=1")
            const it=p.keys()
            assert.equal(it.next().value,"n")
            u.search="?x=1&y=2"
            assert.equal(it.next().value,"y")
            u.href="https://b/?a=1"
            assert.equal(p,u.searchParams)
            assert.deepEqual([...p],[["a","1"]])
            p.delete("a")
            assert.equal(u.href,"https://b/")
            const q=new URLSearchParams([['a',1],['a',2]])
            const out=[]
            q.forEach((v,k,s)=>{out.push(k+v);if(v==="1")s.append("b",3)})
            assert.deepEqual(out,["a1","a2","b3"])
            assert.equal(new URLSearchParams({space:" "}).toString(),"space=+")
            assert.equal(new URLSearchParams("x=%ff%2B").get("x"),"�+")
            assert.throws(()=>new URLSearchParams([[1]]),TypeError)
            const r=new Request("http://a",{method:"POST",body:q})
            assert.equal(r.headers.get("content-type"),"application/x-www-form-urlencoded;charset=UTF-8")
            assert.equal(await r.text(),q.toString())
            console.log("ok")
        """)

    def test_native_watch(self):
        self.js("""
            import fs from "node:fs"
            import {watch} from "node:fs/promises"
            fs.mkdirSync("dir/sub",{recursive:true})
            const w=fs.watch("dir",{recursive:true,encoding:"buffer"})
            assert.equal(w.unref().ref(),w)
            const event=new Promise((ok,fail)=>{
              w.on("error",fail)
              w.on("change",(kind,name)=>{
                assert(Buffer.isBuffer(name))
                if(name.toString()==="sub/文件.txt")ok(kind)
              })
            })
            fs.writeFileSync("dir/sub/文件.txt","a")
            assert(["change","rename"].includes(await event))
            w.close(); w.close()
            const signal=new AbortController()
            const it=watch("dir/sub/文件.txt",{signal:signal.signal})
            fs.writeFileSync("dir/tmp","b")
            fs.renameSync("dir/tmp","dir/sub/文件.txt")
            assert.equal((await it.next()).value.filename,"文件.txt")
            signal.abort()
            let type
            try {while(!(await it.next()).done){}}catch(e){type=e.name}
            assert.equal(type,"AbortError")
            assert.throws(()=>fs.watch("not-present"),/ENOENT/)
            console.log("ok")
        """)

    def test_watch_unreferenced(self):
        self.js("""
            import fs from "node:fs"
            fs.watch(".",{persistent:false},()=>{})
            console.log("ok")
        """)

    def test_upgrade(self):
        self.js(r"""
            import http from 'node:http'
            import net from 'node:net'
            import {once} from 'node:events'
            import {timingSafeEqual} from "node:crypto"
            assert(timingSafeEqual(Buffer.from("abc"),new Uint8Array([97,98,99])))
            assert(!timingSafeEqual(Buffer.from("abc"),Buffer.from("abx")))
            assert.throws(()=>timingSafeEqual(Buffer.alloc(0),Buffer.alloc(1)),RangeError)
            const server=http.createServer(()=>{throw Error("unexpected request")})
            server.listen(0,"127.0.0.1")
            await once(server,"listening")
            server.on("upgrade",(req,socket,head)=>{
              assert.equal(req.socket,socket)
              assert.equal(req.url,"/chat?mode=1")
              assert.equal(req.headers.upgrade,"echo")
              assert(Buffer.isBuffer(head))
              socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n")
              if(head.length)socket.write(head)
              socket.on("data",chunk=>socket.write(chunk))
            })
            const port=server.address().port
            const c=net.connect(port,"127.0.0.1")
            await once(c,"connect")
            const payload=Buffer.from([0,255,254,0,1])
            c.write("GET /chat?mode=1 HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive, Upgrade\r\nUp")
            c.write(Buffer.concat([Buffer.from("grade: echo\r\n\r\n"),payload]))
            let b=Buffer.alloc(0)
            for await (const chunk of c) {
              b=Buffer.concat([b,chunk])
              const idx=b.indexOf("\r\n\r\n")
              if(idx>=0&&b.length>=idx+4+payload.length)break
            }
            assert.equal(b.subarray(-5).toString("hex"),"00fffe0001")
            const r=http.request({port,host:"127.0.0.1",path:"/chat?mode=1",headers:{Upgrade:"echo",Connection:"Upgrade"}})
            const got=once(r,"upgrade");r.end()
            const [response,sock,head]=await got
            assert.equal(response.statusCode,101)
            assert.equal(head.length,0)
            sock.write("ping")
            assert.equal((await once(sock,"data"))[0].toString(),"ping")
            sock.destroy()
            server.close()
            await once(server,"close")
            console.log("ok")
        """)

    def test_upgrade_response(self):
        self.js(r"""
            import http from "node:http"
            import net from "node:net"
            import {once} from "node:events"
            const server=net.createServer(socket=>socket.once("data",bytes=>{
              const path=bytes.toString().split(" ")[1]
              if(path==="/accept"){
                socket.write(Buffer.concat([
                  Buffer.from("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n"),
                  Buffer.from([0,255,128])
                ]))
              } else if(path==="/fixed"){
                socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 6\r\n\r\ndenied")
              } else {
                socket.write("HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 426 Upgrade Required\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nno!")
                socket.write("\r\n0\r\nX-Reason: protocol\r\n\r\n")
              }
            }))
            server.listen(0,"127.0.0.1")
            await once(server,"listening")
            const base="http://127.0.0.1:"+server.address().port
            const options={headers:{Connection:"Upgrade",Upgrade:"echo"}}
            const [res,socket,head]=await once(http.get(base+"/accept",options),"upgrade")
            assert.equal(res.statusCode,101)
            let data=head
            while(data.length<3)data=Buffer.concat([data,(await once(socket,"data"))[0]])
            assert.equal(data.toString("hex"),"00ff80")
            socket.destroy()
            for (const path of ["/fixed","/chunked"]){
              const req=http.get(new URL(path,base),options)
              let hint
              req.on("information",info=>{hint=info.statusCode})
              const [response]=await once(req,"response")
              let body=""
              for await(const bytes of response)body+=bytes
              assert(response.complete)
              if(path==="/fixed"){
                assert.equal(response.statusCode,403)
                assert.equal(body,"denied")
              }else{
                assert.equal(hint,103)
                assert.equal(response.statusCode,426)
                assert.equal(body,"no!")
                assert.equal(response.trailers["x-reason"],"protocol")
              }
            }
            server.close()
            console.log("ok")
        """)

    def test_keep_alive_chunked_and_upgrade(self):
        self.js(r"""
            import http from "node:http"
            import net from "node:net"
            import {once} from "node:events"
            const server=http.createServer(async(req,res)=>{
              let s=""
              for await(const data of req)s+=data
              res.end("ok-"+s)
            })
            server.on("upgrade",(req,socket,head)=>socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\nend"))
            server.listen(0,"127.0.0.1")
            await once(server,"listening")
            const c=net.connect(server.address().port,"127.0.0.1")
            await once(c,"connect")
            c.write("POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\nGET / HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n")
            let s=""
            for await(const chunk of c)s+=chunk
            assert(s.includes("ok-abc"))
            assert(s.indexOf("101 Switching")>s.indexOf("ok-abc"))
            assert(s.endsWith("end"))
            server.close()
            console.log("ok")
        """)

    def test_watch_flags(self):
        for args in (["--watch"], ["run", "--watch", "--tsconfig"],
                     ["--watch", "--unknown", "file.js"], ["--watch", "--tsconfig=", "file.js"]):
            result = subprocess.run([self.binary, *args], cwd=self.root, env=self.env,
                                    capture_output=True, timeout=5, text=True)
            self.assertEqual(result.returncode, 2, args)
            self.assertIn("--watch", result.stderr)
        self.js("""
            import {spawnSync} from "node:child_process"
            const r=spawnSync(process.execPath,["-p","Gelato.args[0]","--watch"],{encoding:"utf8"})
            assert.equal(r.stdout.trim(),"--watch")
            console.log("ok")
        """)

    def test_watch_restart(self):
        dep = self.root / "dep.ts"
        dep.write_text("export const value: number = 1")
        (self.root / "main.ts").write_text(dedent("""
            import {value} from "./dep.ts"
            import {appendFileSync} from "node:fs"
            appendFileSync("history", value+" "+Gelato.args[0]+"\\n")
            setInterval(()=>{},10000)
        """))
        proc = subprocess.Popen([self.binary, "--watch", "main.ts", "test arg"], cwd=self.root,
                                env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        history = self.root / "history"

        def wait_for(n):
            for _ in range(120):
                if proc.poll() is not None:
                    self.fail(proc.stderr.read())
                if history.exists() and len(history.read_text().splitlines()) >= n:
                    return
                time.sleep(.05)
            self.fail("watch did not restart")

        try:
            wait_for(1)
            (self.root / "unrelated.js").write_text("42")
            time.sleep(.35)
            self.assertEqual(history.read_text().splitlines(), ["1 test arg"])
            (self.root / "new").write_text("export const value=2")
            (self.root / "new").replace(dep)
            wait_for(2)
            dep.write_text("export const value =")
            time.sleep(.5)
            dep.write_text("export const value=3")
            wait_for(3)
            self.assertEqual(history.read_text().splitlines(), ["1 test arg","2 test arg","3 test arg"])
        finally:
            proc.terminate()
            try:
                proc.communicate(timeout=5)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.communicate()
        self.assertEqual(proc.returncode,143)


if __name__ == "__main__":
    unittest.main()
