import {host} from "gelato:node-internal"
import {Buffer} from "node:buffer"
export function randomBytes(size,callback){
  if(!Number.isSafeInteger(size)||size<0)throw new RangeError("Invalid byte count")
  const bytes=Buffer.from(host("random",size),"base64")
  if(callback){queueMicrotask(()=>callback(null,bytes));return}
  return bytes
}
export function getRandomValues(view) {
  if(!ArrayBuffer.isView(view)||view instanceof DataView||view instanceof Float32Array||view instanceof Float64Array)
    throw new TypeError("Expected an integer typed array")
  if(view.byteLength>65536)throw new RangeError("Quota exceeded")
  new Uint8Array(view.buffer,view.byteOffset,view.byteLength).set(randomBytes(view.byteLength))
  return view
}
export function randomUUID(){
  const data=randomBytes(16)
  data[6]=(data[6]&15)|64
  data[8]=(data[8]&63)|128
  const s=data.toString("hex")
  return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20)].join("-")
}
export const getHashes=()=>["sha1","sha256","sha384","sha512"]
class Hash {
  #parts=[]
  constructor(algorithm,key){this.algorithm=algorithm.toLowerCase().replace("-","");this.key=key}
  update(data,enc){this.#parts.push(Buffer.from(data,enc));return this}
  digest(encoding){
    const bytes=Buffer.concat(this.#parts)
    this.#parts=null
    const out=Buffer.from(host("digest",this.algorithm,bytes.toString("base64"),this.key),"base64")
    return encoding && encoding!=="buffer" ? out.toString(encoding) : out
  }
}
export const createHash=algorithm=>new Hash(algorithm)
export const createHmac=(algorithm,key,options)=>new Hash(algorithm,Buffer.from(key,options?.encoding).toString("base64"))
export const webcrypto={getRandomValues,randomUUID,subtle:{
  async digest(alg,bytes){return createHash(alg.name||alg).update(bytes).digest().buffer}
}}
globalThis.crypto=webcrypto
export const hash=(name,value,enc='hex')=>createHash(name).update(value).digest(enc)
export function randomFillSync(buffer,offset=0,size=buffer.byteLength-offset){
  new Uint8Array(buffer.buffer??buffer,(buffer.byteOffset??0)+offset,size).set(randomBytes(size))
  return buffer
}
export function timingSafeEqual(a,b){
  function bytes(value){
    if(ArrayBuffer.isView(value))return Buffer.from(value.buffer,value.byteOffset,value.byteLength)
    if(value instanceof ArrayBuffer||value instanceof SharedArrayBuffer)return Buffer.from(value)
    throw new TypeError("Expected an ArrayBuffer or view")
  }
  const left=bytes(a),right=bytes(b)
  if(left.length!==right.length)throw Object.assign(new RangeError("Input buffers must have the same byte length"),{code:"ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH"})
  return host("timingSafeEqual",left.toString("base64"),right.toString("base64"))
}
export default {timingSafeEqual,randomFillSync,hash,getHashes,createHash,createHmac,randomBytes,randomUUID,getRandomValues,webcrypto}
