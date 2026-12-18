import { build } from "vite"
const result = await build({ logLevel: "error", build: { write: true } })
if (!result.output.some(item => item.type === "chunk" && item.code.includes("Scoops")))
  throw new Error("Missing React entry in production bundle")
console.log("React build OK")
