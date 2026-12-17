// 仅供本机互操作测试，管理路由由 tests/h2-client.mjs 驱动。
const [port, certFile, keyFile, otherCert, otherKey] = Gelato.args
let started, release
const first = new Promise(resolve => { started = resolve })
const gate = new Promise(resolve => { release = resolve })

const server = Gelato.serve({
  port: Number(port),
  tls: certFile ? { certFile, keyFile } : undefined,
  async fetch(req, server) {
    const { pathname } = new URL(req.url)
    switch (pathname) {
      case "/wait":
        started()
        await gate
        break
      case "/release":
        await first
        release()
        break
      case "/stream":
        return new Response(ReadableStream.from(["a", "b", "cd"]))
      case "/reload":
        try {
          server.reloadTLS()
        } catch {
          return new Response("invalid", {status: 409})
        }
        break
      case "/manual":
        server.reloadTLS({certFile: otherCert, keyFile: otherKey, watch: false})
        break
      case "/stop":
        server.stop()
        break
    }
    return Response.json([req.httpVersion, req.method, req.url, req.body ? await req.text() : ""])
  }
})
console.log(String(server.url))
