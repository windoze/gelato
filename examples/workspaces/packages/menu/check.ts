import assert from "node:assert/strict"
import { flavours } from "./menu.ts"

assert.equal(flavours.length, 2)
console.log("@shop/menu checked")
