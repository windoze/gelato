// 第一个参数是端口。要开启 HTTPS 和 WSS，再传入证书链与私钥路径。
const [port = "3000", certFile, keyFile] = Gelato.args

const server = Gelato.serve({
  port: Number(port),
  tls: certFile || keyFile ? { certFile, keyFile } : undefined,
  async fetch(request, server) {
    const url = new URL(request.url)
    if (url.pathname === "/ws") {
      if (server.upgrade(request, { data: url.searchParams.get("name") ?? "Gelato" })) return
      return new Response("WebSocket upgrade required", { status: 426 })
    }
    if (url.pathname === "/protocol") return Response.json({ httpVersion: request.httpVersion })
    if (url.pathname === "/upper" && request.method === "POST" && request.body) {
      const stream = request.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new TransformStream({
          transform(text, controller) { controller.enqueue(text.toUpperCase()) }
        }))
        .pipeThrough(new TextEncoderStream())
      return new Response(stream, { headers: { "Content-Type": "text/plain;charset=UTF-8" } })
    }
    if (url.pathname === "/stream") {
      return new Response(new ReadableStream({
        async start(controller) {
          for (let i = 1; i <= 3; i++) {
            controller.enqueue(new TextEncoder().encode("chunk " + i + "\n"))
            await new Promise(resolve => setTimeout(resolve, 200))
          }
          controller.close()
        }
      }), { headers: { "Content-Type": "text/plain;charset=UTF-8" } })
    }
    if (url.pathname === "/count" && request.method === "POST") {
      let bytes = 0
      if (request.body) {
        for await (const chunk of request.body) bytes += chunk.byteLength
      }
      return Response.json({ bytes })
    }
    if (url.pathname === "/") return Response.json({ url: request.url })
    return new Response("Not Found", { status: 404 })
  },
  websocket: {
    protocols: ["echo"],
    open(socket) { socket.send("Hello, " + socket.data + "!") },
    message(socket, value) { socket.send(value) }
  }
})

console.log(String(server.url))
