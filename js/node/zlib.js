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
import {Transform} from "node:stream"

const cleanup=new FinalizationRegistry(id=>host("codecUpdate",id,"close"))
class Codec extends Transform {
  #id
  constructor(mode,opts={}){
    super(opts)
    this.#id=host("codecOpen",mode,opts.level??-1)
    cleanup.register(this,this.#id,this)
  }
  _transform(data,enc,done){
    const value=host("codecUpdate",this.#id,"write",encode(data))
    done(null,value?unpack(value):null)
  }
  _flush(done){
    const value=host("codecUpdate",this.#id,"finish")
    cleanup.unregister(this)
    this.#id=undefined
    done(null,value?unpack(value):null)
  }
  flush(kind,cb){
    if(typeof kind==="function")cb=kind
    const value=host("codecUpdate",this.#id,"flush")
    if(value)this.push(unpack(value))
    if(cb)queueMicrotask(cb)
  }
  destroy(error){
    if(this.#id!==undefined){
      host("codecUpdate",this.#id,"close")
      cleanup.unregister(this)
      this.#id=undefined
    }
    return super.destroy(error)
  }
}
export class Gzip extends Codec {constructor(opts){super("gzip",opts)}}
export class Gunzip extends Codec {constructor(opts){super("gunzip",opts)}}
export const createGzip=opts=>new Gzip(opts),createGunzip=opts=>new Gunzip(opts)
export default {Gzip,Gunzip,createGzip,createGunzip,gzip,gunzip,inflate,deflate,gzipSync,gunzipSync,inflateSync,deflateSync}
