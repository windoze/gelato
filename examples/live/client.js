const base = Gelato.args[0] ?? "http://127.0.0.1:3000/"
const response = await fetch(new URL("/stream", base))
const decoder = new TextDecoder()
for await (const chunk of response.body) {
  console.log(decoder.decode(chunk, { stream: true }).trimEnd())
}

const upload = await fetch(new URL("/count", base), {
  method: "POST",
  body: (async function* () {
    yield "你好"
    yield "!"
  })()
})
console.log(await upload.json())

const socket = new WebSocket(new URL("/ws?name=Scoop", base), "echo")
socket.onopen = () => socket.send("ping")
socket.onmessage = event => {
  console.log(event.data)
  if (event.data === "ping") socket.close(1000, "done")
}
socket.onerror = event => console.error(event.message)
socket.onclose = event => console.log("closed", event.code, event.reason)
