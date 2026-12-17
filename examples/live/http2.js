// 配合 main.js 运行。先等待第一段的回显，收到后才发送第二段。
const base = Gelato.args[0] ?? "http://127.0.0.1:3000"
let upload
const body = new ReadableStream({
  start(controller) {
    upload = controller
    controller.enqueue("hello")
  }
})
const response = await fetch(new URL("/upper", base), {
  method: "POST", http2: true, body
})
if (!response.ok) throw new Error("HTTP " + response.status)
console.log("HTTP/" + response.httpVersion)
const reader = response.body.getReader({ mode: "byob" })
const first = await reader.read(new Uint8Array(5), { min: 5 })
console.log(new TextDecoder().decode(first.value))
reader.releaseLock()
upload.enqueue("gelato 🍨")
upload.close()
let rest = ""
await response.body.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
  write(text) { rest += text },
  close() { console.log(rest) }
}))
