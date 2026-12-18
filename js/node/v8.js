import {Buffer} from "node:buffer"
const encode=globalThis.__scoopSerialize,decode=globalThis.__scoopDeserialize
delete globalThis.__scoopSerialize
delete globalThis.__scoopDeserialize
export const serialize=value=>Buffer.from(encode(value))
export const deserialize=bytes=>decode(bytes)
export default {serialize,deserialize}
