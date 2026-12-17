"""用临时端口和临时证书测试Web Streams、HTTP/2、WebSocket 和 TLS。"""

import base64
import hashlib
import http.client
import json
import os
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

BINARY = Path(sys.argv.pop(1)).resolve()
TESTS = Path(__file__).resolve().parent
EXAMPLES = TESTS.parent / "examples/live"


@contextmanager
def serve(path, *args, graceful=False):
    with subprocess.Popen([BINARY, path, "0", *args], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, encoding="utf-8") as proc:
        timer = threading.Timer(18, proc.kill)
        timer.start()
        try:
            url = proc.stdout.readline().strip()
            if not url:
                raise AssertionError(proc.stderr.read())
            yield url
            if graceful and proc.wait(timeout=5) != 0:
                raise AssertionError(proc.stderr.read())
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.terminate()
            elif not graceful:
                raise AssertionError(f"server exited: {proc.returncode} {proc.stderr.read()}")


def frame(opcode, data, final=True):
    # 客户端掩码和短帧只用于这个独立的协议互操作测试。
    mask = os.urandom(4)
    assert len(data) < 126
    payload = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    return bytes([(0x80 if final else 0) | opcode, 0x80 | len(data)]) + mask + payload


def receive(stream):
    opcode, parts = None, []
    while True:
        first, size = stream.read(2)
        kind = first & 15
        if first & 112 or size >= 126 or (opcode is None) == (kind == 0):
            raise AssertionError((first, size))
        if opcode is None:
            opcode = kind
        parts.append(stream.read(size))
        if first & 128:
            return opcode, b"".join(parts)
        if kind >= 8:
            raise AssertionError("fragmented control frame")


class LiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def script(self, body):
        path = self.root / "main.js"
        path.write_text(body, encoding="utf-8")
        return path

    def invoke(self, path, *args, status=0):
        p = subprocess.run([BINARY, path, *args], capture_output=True, encoding="utf-8", timeout=12)
        self.assertEqual(p.returncode, status, (p.stdout, p.stderr))
        if status == 0:
            self.assertEqual(p.stderr, "")
        return p.stdout.splitlines()

    def test_incremental_in_both_directions(self):
        # 用双向握手代替等待固定时间。缓冲完整请求或响应任意一端都会导致超时。
        lines = self.invoke(self.script("""
            let uploaded, resume
            const seen = new Promise(r => { uploaded = r })
            const gate = new Promise(r => { resume = r })
            const s = Gelato.serve({port: 0, async fetch(req) {
              if (req.method === "POST") {
                let value = ""
                for await (const data of req.body) {
                  value += new TextDecoder().decode(data)
                  uploaded()
                }
                return new Response(value)
              }
              return new Response(new ReadableStream({ async start(c) {
                c.enqueue("first")
                await gate
                c.enqueue("second")
                c.close()
              }}))
            }})
            const response = await fetch(s.url)
            const reader = response.body.getReader()
            console.log(new TextDecoder().decode((await reader.read()).value), response.bodyUsed)
            const post = await fetch(s.url, { method: "POST", body: (async function*(){
              yield "hello"
              await seen
              yield " world"
            })() })
            console.log(await post.text())
            resume()
            console.log(new TextDecoder().decode((await reader.read()).value))
            console.log((await reader.read()).done)
            reader.releaseLock()
            await s.stop()
        """))
        self.assertEqual(lines, ["first true", "hello world", "second", "true"])

    def test_cancel_during_read_and_early_response(self):
        lines = self.invoke(self.script("""
            const s = Gelato.serve({port: 0, fetch(req) {
              if (req.method === "POST") return new Response("too early")
              return new Response(new ReadableStream({start(c){c.enqueue("first")}}))
            }})
            const reader = (await fetch(s.url)).body.getReader()
            await reader.read()
            const pending = reader.read()
            await new Promise(done => setTimeout(done, 5))
            await reader.cancel()
            console.log((await pending).done)
            try {
              await fetch(s.url, {method: "POST", body: new ReadableStream({start(c){c.enqueue("part")}})})
            } catch(e) { console.log(e.name) }
            await s.stop(true)
        """))
        self.assertEqual(lines, ["true", "TypeError"])

    def test_stream_helpers_and_reuse(self):
        lines = self.invoke(self.script("""
            const s = Gelato.serve({port: 0, fetch() { return new Response("ok") }})
            for (let i = 0; i < 16; ++i) await fetch(s.url)
            const r = await fetch(s.url)
            console.log(await r.clone().text(), await r.text())
            await s.stop()
            const bytes = new TextEncoder().encode("🍨")
            const d = new TextDecoder()
            console.log(d.decode(bytes.slice(0, 2), {stream:true}) + d.decode(bytes.slice(2)))
            let n = 0
            const stream = new ReadableStream({
              pull(c) { if (n === 3) c.close(); else c.enqueue(String(++n)) }
            })
            const response = new Response(stream)
            console.log(await response.text(), response.bodyUsed, stream.locked)
            const broken = new ReadableStream({pull(c) { c.error(new Error("broken")) }})
            try { await new Response(broken).text() } catch(e) { console.log(e.message) }
        """))
        self.assertEqual(lines, ["ok ok", "🍨", "123 true false", "broken"])

    def test_stream_larger_than_buffer_limit(self):
        lines = self.invoke(self.script("""
            let start
            const ready = new Promise(resolve => { start = resolve })
            const server = Gelato.serve({port: 0, fetch() {
              return new Response((async function* () {
                await ready
                const block = new Uint8Array(65536)
                for (let i = 0; i < 272; ++i) yield block
              })())
            }})
            const response = await fetch(server.url)
            start()
            let size = 0
            for await (const block of response.body) size += block.length
            console.log(size)
            await server.stop()
        """))
        self.assertEqual(lines, [str(17 * 1024 * 1024)])

    def test_socket_client_and_shutdown(self):
        lines = self.invoke(self.script("""
            const server = Gelato.serve({port: 0, fetch(req, s) {
              if (new URL(req.url).pathname === "/ws" && s.upgrade(req)) return
              return new Response("Forbidden", {status:403})
            },websocket:{message(ws,v) {ws.send(v)}}})
            const bad = new WebSocket(server.url)
            bad.onerror = () => console.log("rejected")
            await new Promise(done => bad.addEventListener("close", done))
            const ws = new WebSocket(new URL("/ws", String(server.url).replace("http:", "ws:")))
            ws.onopen = () => ws.send(new Uint8Array([0,128,255]))
            ws.onmessage = event => {
              console.log([...new Uint8Array(event.data)])
              server.stop()
            }
            ws.onclose = event => console.log(event.code, ws.readyState)
            await server.closed
        """))
        self.assertEqual(lines, ["rejected", "[0,128,255]", "1001 3"])

    def check_socket(self, url, context=None, on_open=None):
        target = urlsplit(url)
        with socket.create_connection((target.hostname, target.port), timeout=5) as tcp:
            conn = context.wrap_socket(tcp, server_hostname=target.hostname) if context else tcp
            with conn, conn.makefile("rb") as stream:
                key = base64.b64encode(os.urandom(16))
                conn.sendall(
                    b"GET /ws?name=Python HTTP/1.1\r\nHost: " + target.netloc.encode() +
                    b"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
                    b"Sec-WebSocket-Protocol: echo\r\nSec-WebSocket-Key: " + key + b"\r\n\r\n")
                self.assertTrue(stream.readline().startswith(b"HTTP/1.1 101"))
                headers = http.client.parse_headers(stream)
                magic = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
                accept = base64.b64encode(hashlib.sha1(key + magic).digest()).decode()
                self.assertEqual(headers["Sec-WebSocket-Accept"], accept)
                self.assertEqual(headers["Sec-WebSocket-Protocol"], "echo")
                self.assertEqual(receive(stream), (1, b"Hello, Python!"))
                if on_open:
                    on_open()
                text = "你好".encode()
                conn.sendall(frame(1, text[:2], final=False) + frame(0, text[2:]))
                self.assertEqual(receive(stream), (1, text))
                conn.sendall(frame(2, b"\x00\xff"))
                self.assertEqual(receive(stream), (2, b"\x00\xff"))
                conn.sendall(frame(9, b"hi"))
                self.assertEqual(receive(stream), (10, b"hi"))
                conn.sendall(frame(8, struct.pack(">H", 1000)))
                self.assertEqual(receive(stream), (8, b"\x03\xe8"))

    def test_tsx_http_service(self):
        with serve(EXAMPLES.parent / "typescript" / "main.tsx") as url:
            lines = self.invoke(self.script("""
                const response = await fetch(Gelato.args[0], {http2: true})
                console.log(response.httpVersion, response.headers.get("content-type"))
                console.log(await response.text())
            """), url)
            self.assertEqual(lines[0], "2.0 text/html; charset=utf-8")
            self.assertIn('<h1 class="title">Gelato 🍨</h1>', lines[1])
            self.assertIn("海盐 &amp; 焦糖", lines[1])

    def test_react_http_service(self):
        with serve(EXAMPLES.parent / "react" / "main.tsx") as url:
            lines = self.invoke(self.script("""
                const response = await fetch(new URL("/?name=%3Cb%3E", Gelato.args[0]), {http2: true})
                console.log(response.httpVersion, response.headers.get("content-type"))
                console.log(await response.text())
            """), url)
            self.assertEqual(lines[0], "2.0 text/html; charset=utf-8")
            self.assertIn("Gelato 🍨", lines[1])
            self.assertIn("&lt;b&gt;", lines[1])
            self.assertIn("海盐 &amp; 焦糖", lines[1])

    def test_plain_example_and_websocket(self):
        with serve(EXAMPLES / "main.js") as url:
            self.check_socket(url)
            self.assertEqual(self.invoke(EXAMPLES / "client.js", url), [
                "chunk 1", "chunk 2", "chunk 3", '{"bytes":7}',
                "Hello, Scoop!", "ping", "closed 1000 done"
            ])

    def certificate(self, name):
        cert, key, config = [self.root / (name + suffix) for suffix in [".pem", ".key", ".cnf"]]
        config.write_text("""[req]
distinguished_name = name
x509_extensions = server
prompt = no
[name]
CN = localhost
[server]
subjectAltName = IP:127.0.0.1,DNS:localhost
""")
        subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
                        "-config", config, "-keyout", key, "-out", cert], check=True, capture_output=True)
        return cert, key

    def test_web_streams(self):
        self.assertEqual(self.invoke(TESTS / "streams.js"), ["streams ok"])

    def check_h2(self, *keys):
        with serve(TESTS / "h2-server.js", *keys, graceful=True) as url:
            subprocess.run(["node", TESTS / "h2-client.mjs", url, *keys], check=True, timeout=12)

    def test_http2_multiplex(self):
        self.check_h2()

    def test_http2_tls_rotation(self):
        self.check_h2(*self.certificate("original"), *self.certificate("replacement"))

    def test_http2_fetch_and_byob(self):
        with serve(EXAMPLES / "main.js") as url:
            self.assertEqual(self.invoke(EXAMPLES / "http2.js", url),
                             ["HTTP/2.0", "HELLO", "GELATO 🍨"])
            lines = self.invoke(self.script("""
                const url = new URL("/protocol", Gelato.args[0])
                for (const http2 of [true, false, undefined]) {
                  const request = new Request(url, {http2}).clone()
                  const response = await fetch(request)
                  console.log(response.httpVersion, (await response.json()).httpVersion)
                }
            """), url)
            self.assertEqual(lines, ["2.0 2.0", "1.1 1.1", "1.1 1.1"])

    def test_http2_disabled(self):
        lines = self.invoke(self.script("""
            const s = Gelato.serve({port: 0, http2: false, fetch: r => new Response(r.httpVersion)})
            try {
              try { await fetch(s.url, {http2: true}) } catch (e) { console.log(e.name) }
              console.log(await (await fetch(s.url)).text())
            } finally { await s.stop() }
        """))
        self.assertEqual(lines, ["TypeError", "1.1"])

    def test_http2_flow_control(self):
        # 每个请求都跨越多个流控窗口。读缓冲区与写入块故意不对齐。
        lines = self.invoke(self.script("""
            const server = Gelato.serve({port: 0, fetch: req => new Response(req.body)})
            async function echo(id) {
              const block = new Uint8Array(65537).fill(id)
              const body = ReadableStream.from(Array(20).fill(block))
              const r = await fetch(server.url, {http2: true, method: "POST", body})
              const reader = r.body.getReader({mode: "byob"})
              let buffer = new ArrayBuffer(17777)
              let total = 0
              for (;;) {
                const {done, value} = await reader.read(new Uint8Array(buffer), {min: 5000})
                if (value.some(b => b !== id)) throw new Error("interleaved streams")
                total += value.byteLength
                if (done) return total
                buffer = value.buffer
              }
            }
            try {
              console.log(await Promise.all([echo(1), echo(2), echo(3)]))
            } finally { await server.stop(true) }
        """))
        self.assertEqual(json.loads(lines[0]), [65537 * 20] * 3)

    def test_http2_cancel_duplex(self):
        lines = self.invoke(self.script("""
            const server = Gelato.serve({port: 0, fetch: request => new Response(request.body)})
            try {
              let resolve
              const cancelled = new Promise(done => { resolve = done })
              const body = new ReadableStream({
                start(c) { c.enqueue("a") },
                cancel() { resolve() }
              })
              const response = await fetch(server.url, { method: "POST", http2: true, body })
              const reader = response.body.getReader()
              console.log((await reader.read()).value[0])
              await reader.cancel()
              await cancelled
              console.log("cancelled")
            } finally { await server.stop(true) }
        """))
        self.assertEqual(lines, ["97", "cancelled"])

    def test_wss_survives_tls_rotation(self):
        cert, key = self.certificate("original")
        new_cert, new_key = self.certificate("new")
        old = ssl.create_default_context(cafile=str(cert))
        new = ssl.create_default_context(cafile=str(new_cert))
        with serve(EXAMPLES / "main.js", cert, key) as url:
            def rotate():
                new_cert.replace(cert)
                new_key.replace(key)
                self.check_socket(url, new)

            # 第一条 WSS 连接收到欢迎消息后切换证书，第二条关闭后再使用第一条。
            self.check_socket(url, old, on_open=rotate)

    def test_https_and_wss(self):
        cert, key = self.certificate("server")
        with serve(EXAMPLES / "main.js", cert, key) as url:
            target = urlsplit(url)
            self.assertEqual(target.scheme, "https")
            untrusted = http.client.HTTPSConnection(target.netloc, timeout=5)
            try:
                with self.assertRaises(ssl.SSLCertVerificationError):
                    untrusted.request("GET", "/")
            finally:
                untrusted.close()
            context = ssl.create_default_context(cafile=str(cert))
            context.set_alpn_protocols(["http/1.1"])
            conn = http.client.HTTPSConnection(target.netloc, context=context, timeout=5)
            try:
                conn.request("GET", "/")
                self.assertEqual(conn.sock.selected_alpn_protocol(), "http/1.1")
                self.assertEqual(conn.getresponse().read(), ('{"url":"' + url + '"}').encode())
            finally:
                conn.close()
            self.check_socket(url, context)
        self.invoke(EXAMPLES / "main.js", "0", cert, cert, status=1)
        pem = json.dumps({"cert": cert.read_text(), "key": key.read_text()})
        script = self.script("const tls = " + pem + """
            const server = Gelato.serve({tls, http2: false, port: 0, fetch() {return new Response("inline")}})
            server.reloadTLS(tls)
            console.log(String(server.url))
        """)
        context.set_alpn_protocols(["h2", "http/1.1"])
        with serve(script) as url:
            conn = http.client.HTTPSConnection(urlsplit(url).netloc, context=context, timeout=5)
            try:
                conn.request("GET", "/")
                self.assertEqual(conn.sock.selected_alpn_protocol(), "http/1.1")
                self.assertEqual(conn.getresponse().read(), b"inline")
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
