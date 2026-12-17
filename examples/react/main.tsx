import { createContext, useContext, useId, useState } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"

const Shop = createContext("Gelato")

function Menu({ name }: { name: string }) {
  const id = useId()
  const shop = useContext(Shop)
  const [flavours] = useState(["抹茶", "海盐 & 焦糖"])
  return <main aria-labelledby={id}>
    <h1 id={id}>{shop} · {name}</h1>
    <ul>{flavours.map(flavour => <li key={flavour}>{flavour}</li>)}</ul>
  </main>
}

function Page({ name }: { name: string }) {
  return <html lang="zh-CN">
    <head><meta charSet="utf-8" /><title>Gelato</title></head>
    <body><Shop.Provider value="Gelato 🍨"><Menu name={name} /></Shop.Provider></body>
  </html>
}

if (!Gelato.args.length) {
  console.log(renderToStaticMarkup(<Page name="今日菜单" />))
} else {
  const server = Gelato.serve({
    port: Number(Gelato.args[0]),
    async fetch(request: Request) {
      const name = new URL(request.url).searchParams.get("name") ?? "今日菜单"
      const body = await renderToReadableStream(<Page name={name} />)
      return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
    }
  })
  console.log(String(server.url))
}
