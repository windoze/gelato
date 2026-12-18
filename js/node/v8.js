import {Buffer} from "node:buffer"
const encode=globalThis.__scoopSerialize,decode=globalThis.__scoopDeserialize
delete globalThis.__scoopSerialize
delete globalThis.__scoopDeserialize
export const serialize=value=>Buffer.from(encode(value))
export const deserialize=bytes=>decode(bytes)
// Serialize before detaching so failed clones leave the caller's buffers usable.
globalThis.structuredClone = function structuredClone(value, options = {}) {
  if (!arguments.length) throw new TypeError("Expected a value to clone")
  const transfers = new Set()
  for (const item of options?.transfer ?? []) {
    if (!(item instanceof ArrayBuffer) || item.detached || transfers.has(item))
      throw new DOMException("Invalid ArrayBuffer transfer", "DataCloneError")
    transfers.add(item)
  }
  let copy
  try { copy = decode(encode(value)) }
  catch (error) { throw new DOMException(error.message, "DataCloneError") }
  for (const item of transfers) item.transfer(0)
  return copy
}
export default {serialize,deserialize}
