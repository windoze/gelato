const base = Gelato.args[0] ?? "http://127.0.0.1:3000/"
const request = new Request(new URL("/echo", base), {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ message: "你好，Gelato!" })
})

const response = await fetch(request)
if (!response.ok) throw new Error("HTTP " + response.status)
console.log((await response.json()).message)
