"""使用 python3 tests/http_runtime.py target/gelato 运行，只访问本机回环地址。"""

import gzip
import subprocess
import sys
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BINARY = Path(sys.argv.pop(1)).resolve()


class Origin(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/result")
            body = b""
        else:
            self.send_response(404, "Missing")
            self.send_header("Content-Encoding", "gzip")
            payload = bytes(16 * 1024 * 1024 + 1) if self.path == "/large" else self.path.encode()
            body = gzip.compress(payload)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(201)
        self.send_header("X-Echo", self.headers["X-Test"])
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class HttpTests(unittest.TestCase):
    def script(self, source):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "main.js"
        path.write_text(source, encoding="utf-8")
        return path

    def invoke(self, source, *args, status=0):
        p = subprocess.run([BINARY, self.script(source), *args], capture_output=True,
                           encoding="utf-8", timeout=12)
        self.assertEqual(p.returncode, status, (p.stdout, p.stderr))
        if status == 0:
            self.assertEqual(p.stderr, "")
        return p.stdout.splitlines(), p.stderr

    def test_web_values(self):
        lines, _ = self.invoke(r"""
            const source = new Uint8Array([9, 0, 255, 9])
            const req = new Request("http://example.org/data", {
              method: "post", headers: [["X-Q", " a "], ["x-q", "b"]],
              body: source.subarray(1, 3)
            })
            source.fill(0)
            const copy = req.clone()
            console.log(req.method, req.headers.get("X-Q"), [...await req.bytes()])
            console.log(req.bodyUsed, copy.bodyUsed, [...new Uint8Array(await copy.arrayBuffer())])
            const json = Response.json({ name: "🍨" }, { status: 201 })
            console.log(json.status, json.ok, json.headers.get("Content-Type"),
                        (await json.clone().json()).name, await json.text())
            for (const invalid of [
              () => req.text(), () => json.clone(),
              () => new Request("http://example.org", { body: "x" }),
              () => new Response("x", { status: 204 }), () => new Response(null, { status: 700 }),
              () => new Headers({ "x-a": "a\r\nb" }), () => fetch("file:///tmp/input")
            ]) {
              try { await invalid() } catch (error) { console.log(error.name) }
            }
        """)
        self.assertEqual(lines, [
            "POST a, b [0,255]", "true false [0,255]",
            '201 true application/json 🍨 {"name":"🍨"}',
            *["TypeError"] * 4, "RangeError", "TypeError", "TypeError",
        ])

    def test_abort_before_headers_and_during_body(self):
        class SlowOrigin(Origin):
            def do_GET(self):
                self.close_connection = True
                if self.path == "/body":
                    self.send_response(200)
                    self.send_header("Content-Length", "100000")
                    self.end_headers()
                    self.wfile.write(b"a")
                # Do not finish the response. A cancelled client must close
                # the socket without waiting for more data or a server timeout.
                self.connection.settimeout(9)
                try:
                    self.connection.recv(1)
                except OSError:
                    pass

        with ThreadingHTTPServer(("127.0.0.1", 0), SlowOrigin) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                lines, _ = self.invoke("""
                    import assert from "node:assert/strict"
                    import http from "node:http"
                    const url = Gelato.args[0]
                    const early = new AbortController()
                    const req = new Request(url, {signal:early.signal}).clone()
                    assert.notEqual(req.signal, early.signal)
                    const first = fetch(req)
                    early.abort(new Error("early"))
                    assert.equal(req.signal.reason, early.signal.reason)
                    await assert.rejects(first, e => e === early.signal.reason)
                    await assert.rejects(fetch(req), e => e === early.signal.reason)
                    await assert.rejects(fetch(url, {signal:AbortSignal.timeout(100)}), {name:"TimeoutError"})
                    const controller = new AbortController()
                    const response = await fetch(url + "/body", {signal:controller.signal})
                    const reader = response.body.getReader()
                    assert.equal((await reader.read()).value[0], 97)
                    const pending = reader.read()
                    controller.abort()
                    await assert.rejects(pending, e => e === controller.signal.reason)
                    const agent = new http.Agent()
                    const signal = new AbortController().signal
                    const error = await new Promise(resolve => {
                      const request = http.get(url, {agent, signal})
                      request.on("error", resolve)
                      setTimeout(() => agent.destroy(), 100)
                    })
                    assert.equal(error.name, "AbortError")
                    assert(!signal.aborted)
                    console.log("cancelled")
                """, f"http://127.0.0.1:{server.server_port}")
                self.assertEqual(lines, ["cancelled"])
            finally:
                server.shutdown()
                thread.join()

    def test_fetch_from_python(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), Origin) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                lines, _ = self.invoke("""
                    const base = Gelato.args[0]
                    const request = new Request(base, {
                      method: "POST", headers: { "x-test": "sent" }, body: "你好"
                    })
                    const post = await fetch(request)
                    console.log(request.bodyUsed, post.status, post.headers.get("X-Echo"), await post.text())
                    const url = new URL("/redirect#omit", base)
                    const manual = await fetch(url, {redirect: "manual"})
                    console.log(manual.status, manual.redirected, manual.headers.get("location"))
                    try { await fetch(url, {redirect: "error"}) } catch (e) { console.log(e.name) }
                    const res = await fetch(url)
                    console.log(res.status, res.statusText, res.ok, res.redirected,
                                new URL(res.url).pathname, await res.text())
                    try { await (await fetch(base + "/large")).bytes() } catch (e) { console.log(e.name) }
                    fetch(base + "/last").then(r => r.text()).then(console.log)
                """, f"http://127.0.0.1:{server.server_port}")
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(lines, ["true 201 sent 你好", "302 false /result", "TypeError",
                                 "404 Missing false true /result /result", "TypeError", "/last"])

    def test_serve_to_python(self):
        path = self.script("""
            const s = Gelato.serve({ port: 0, async fetch(req, server) {
              const url = new URL(req.url)
              if (url.pathname === "/stop") {
                server.stop()
                return new Response(null, {status: 204})
              }
              if (url.pathname === "/binary") return new Response(await req.arrayBuffer())
              if (url.pathname === "/fail") throw new Error("handler failed")
              if (url.pathname !== "/ok") return new Response("missing", {status: 404})
              return Response.json({
                name: url.searchParams.get("name"), method: req.method,
                tag: req.headers.get("X-Tag"), data: await req.json()
              }, {status: 201, headers: [["Set-Cookie","k=1"],["Set-Cookie","j=2"]]})
            }})
            console.log(s.port)
        """)
        # 主模块已经结束，只有监听器使进程保持运行。
        with subprocess.Popen([BINARY, path], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              encoding="utf-8") as proc:
            watchdog = threading.Timer(12, proc.kill)
            watchdog.start()
            try:
                port = proc.stdout.readline().strip()
                self.assertTrue(port.isdigit(), port)
                # 只发送超限长度，在上传前得到拒绝。
                large = HTTPConnection("127.0.0.1", int(port), timeout=5)
                try:
                    large.request("POST", "/ok", headers={
                        "Content-Length": str(8 * 1024 * 1024 + 1),
                        "Expect": "100-continue", "Connection": "close",
                    })
                    self.assertEqual(large.getresponse().status, 413)
                finally:
                    large.close()
                conn = HTTPConnection("127.0.0.1", int(port), timeout=5)
                self.addCleanup(conn.close)
                conn.request("POST", "/ok?name=a+b", b'{"k":42}', {"x-tag": "yes"})
                r = conn.getresponse()
                self.assertEqual(r.status, 201)
                self.assertEqual(r.getheader("content-type"), "application/json")
                self.assertEqual(r.headers.get_all("set-cookie"), ["k=1", "j=2"])
                self.assertEqual(r.read(), b'{"name":"a b","method":"POST","tag":"yes","data":{"k":42}}')
                for method, url, data, status, expected in [
                    ("POST", "/binary", b"\x00\xff\xc0", 200, b"\x00\xff\xc0"),
                    ("GET", "/fail", None, 500, b"Internal Server Error"),
                    ("GET", "/missing", None, 404, b"missing"),
                    ("HEAD", "/missing", None, 404, b""),
                    ("GET", "/stop", None, 204, b""),
                ]:
                    conn.request(method, url, data)
                    r = conn.getresponse()
                    self.assertEqual((r.status, r.read()), (status, expected))
                conn.close()
                out, err = proc.communicate(timeout=5)
                self.assertEqual((proc.returncode, out), (0, ""))
                self.assertIn("handler failed", err)
            finally:
                watchdog.cancel()
                if proc.poll() is None:
                    proc.kill()

    def test_concurrent_handlers_and_nested_fetch(self):
        lines, _ = self.invoke("""
            let release
            const gate = new Promise(r => { release = r })
            const s = Gelato.serve({
              port: 0,
              async fetch(req) {
                const url = new URL(req.url)
                if (url.pathname === "/wait") await gate
                if (url.pathname === "/release") setTimeout(release, 1)
                if (url.pathname === "/proxy") return fetch(new URL("/source", url))
                if (url.pathname === "/error") throw Error("oops")
                return new Response(url.pathname)
              },
              error(e) { return new Response(e.message, { status: 503 }) }
            })
            const get = async path => (await fetch(new URL(path, s.url))).text()
            console.log(await Promise.all(["/wait", "/release", "/proxy", "/error"].map(get)))
            const paths = Array.from({ length: 32 }, (_, n) => "/" + n)
            console.log((await Promise.all(paths.map(get))).every((p, i) => p === paths[i]))
            await s.stop()
            await s.closed
            await s.stop(true)
        """)
        self.assertEqual(lines, ['["/wait","/release","/source","oops"]', "true"])

    def test_listen_and_transport_errors(self):
        lines, _ = self.invoke("""
            const s = Gelato.serve({ port: 0, fetch() { return new Response() } })
            try { Gelato.serve({port: s.port, fetch() {}}) } catch { console.log("busy") }
            await s.stop(true)
            try { await fetch(s.url) } catch (error) { console.log(error.name) }
        """)
        self.assertEqual(lines, ["busy", "TypeError"])

    def test_force_stop_pending_handler(self):
        lines, _ = self.invoke("""
            const s = Gelato.serve({ port: 0, fetch() {
              setTimeout(() => s.stop(true), 1)
              return new Promise(() => {})
            }})
            try { await fetch(s.url) } catch (err) { console.log(err.name) }
            await s.closed
            console.log("done")
        """)
        self.assertEqual(lines, ["TypeError", "done"])

    def test_entry_failure_with_active_listener(self):
        _, err = self.invoke("""
            Gelato.serve({ port: 0, fetch() {} })
            throw Error("entry failed")
        """, status=1)
        self.assertIn("entry failed", err)


if __name__ == "__main__":
    unittest.main()
