import { createServer } from "vite"
import { existsSync, writeFileSync } from "node:fs"
const server = await createServer({logLevel:"error"})
await server.listen()
const base = "http://127.0.0.1:" + server.httpServer.address().port
console.log("READY", base)
if (process.env.GELATO_REACT_TEST) {
  writeFileSync(".address", base)
  const timer = setInterval(async () => {
    if (existsSync(".stop")) {
      clearInterval(timer)
      await server.close()
    }
  }, 100)
}
