import { renderToString } from "gelato:jsx"
import { Title } from "@ui/title"
import { menu, type Flavour } from "./menu.ts"

function Menu({ items }: { items: Flavour[] }) {
  return <>
    <Title>Gelato 🍨</Title>
    <ul>{items.map(item => <li key={item.name}>{item.name} · ¥{item.price}</li>)}</ul>
  </>
}

const page = renderToString(<main><Menu items={menu} /></main>)
if (Gelato.args.length === 0) {
  console.log(page)
} else {
  const server = Gelato.serve({
    port: Number(Gelato.args[0]),
    fetch() {
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } })
    }
  })
  console.log(String(server.url))
}
