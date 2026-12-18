import {host,asyncFile} from "gelato:node-internal"
import {Buffer} from "node:buffer"
const encode=x=>Buffer.from(x).toString("base64")
const unpack=x=>Buffer.from(x,"base64")
const sync=op=>input=>unpack(host(op,encode(input)))
const codec=op=>(input,opts,cb)=>{
  if(typeof opts==="function")cb=opts
  asyncFile(op,encode(input)).then(data=>cb(null,unpack(data)),cb)
}
export const gzip=codec("gzip"),gunzip=codec("gunzip"),deflate=codec("deflate"),inflate=codec("inflate")
export const gzipSync=sync("gzip"),gunzipSync=sync("gunzip"),deflateSync=sync("deflate"),inflateSync=sync("inflate")
export default {gzip,gunzip,inflate,deflate,gzipSync,gunzipSync,inflateSync,deflateSync}
