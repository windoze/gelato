const server = Gelato.serve({
  port: Number(Gelato.args[0] ?? 3000),
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/hello") {
      const name = url.searchParams.get("name") ?? "Gelato"
      return Response.json({ message: "Hello, " + name + "!" })
    }
    if (url.pathname === "/echo" && request.method === "POST") {
      try {
        return Response.json(await request.json())
      } catch {
        return new Response("Expected JSON", { status: 400 })
      }
    }
    return new Response("Not Found", { status: 404 })
  }
})

console.log("Listening on " + server.url)
