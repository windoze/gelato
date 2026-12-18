import { flavours } from "@shop/menu"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"

const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"))
const hash = createHash("sha256").update(JSON.stringify(flavours)).digest("hex")
console.log(pkg.name, flavours.join(" / "), hash.slice(0, 8))
