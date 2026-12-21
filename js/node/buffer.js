function type(enc) {
  const key=String(enc||"utf8").toLowerCase().replace("-","")
  if (key==="binary") return "latin1"
  if (key==="ucs2") return "utf16le"
  if (!["utf8","utf16le","latin1","ascii","hex","base64","base64url"].includes(key))
    throw new TypeError("Unknown encoding " + enc)
  return key
}
function encode(text,encoding) {
  switch(type(encoding)) {
    case "utf8": return new TextEncoder().encode(text)
    case "hex": return Uint8Array.fromHex(text.match(/^(?:[a-f0-9]{2})*/i)[0])
    case "base64": case "base64url":
      return Uint8Array.fromBase64(text.replace(/-/g,"+").replace(/_/g,"/").replace(/\s/g,"").replace(/=+$/,""))
    case "utf16le": {
      const b = new Uint8Array(text.length*2)
      for(let i=0;i<text.length;i++){const v=text.charCodeAt(i);b[i*2]=v;b[i*2+1]=v>>8}
      return b
    }
    default: {
      const b=new Uint8Array(text.length)
      for(let i=0;i<b.length;i++)b[i]=text.charCodeAt(i)
      return b
    }
  }
}
export class Buffer extends Uint8Array {
  static from(value, enc, length) {
    if (typeof value==="string") return new Buffer(encode(value,enc))
    if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return new Buffer(value,enc,length)
    if (value?.type==="Buffer" && Array.isArray(value.data)) return new Buffer(value.data)
    if (value==null || typeof value==="number") throw new TypeError("Expected string or bytes")
    return new Buffer(value)
  }
  static alloc(size,fill=0,enc){ return new Buffer(size).fill(fill,0,size,enc) }
  static allocUnsafe(size){return new Buffer(size)}
  static allocUnsafeSlow(size){return new Buffer(size)}
  static isBuffer(b){return b instanceof Buffer}
  static isEncoding(e){try{return typeof e==="string" && !!e && !!type(e)}catch{return false}}
  static byteLength(value,enc){return typeof value==="string"?encode(value,enc).length:value.byteLength}
  static concat(list,length=list.reduce((n,b)=>n+b.length,0)){
    const out=new Buffer(length)
    let offset=0
    for(const item of list) {
      if(offset>=length)break
      out.set(item.subarray(0,length-offset),offset)
      offset+=item.length
    }
    return out
  }
  static compare(a,b){
    for(let i=0;i<Math.min(a.length,b.length);i++) if(a[i]!==b[i])return Math.sign(a[i]-b[i])
    return Math.sign(a.length-b.length)
  }
  compare(b,start,end,from,to){return Buffer.compare(this.subarray(from,to),b.subarray(start,end))}
  equals(b){return Buffer.compare(this,b)===0}
  slice(start,end){return this.subarray(start,end)}
  toJSON(){return {type:"Buffer",data:Array.from(this)}}
  toString(encoding="utf8",start=0,end=this.length){
    const bytes=this.subarray(Math.max(0,start),Math.max(0,end))
    const enc=type(encoding)
    if(enc==="utf8")return new TextDecoder("utf8",{ignoreBOM:true}).decode(bytes)
    if(enc==="hex")return bytes.toHex()
    if(enc==="base64")return bytes.toBase64()
    if(enc==="base64url")return bytes.toBase64({alphabet:"base64url",omitPadding:true})
    let result=""
    for(let i=0;i<bytes.length;i++) {
      if(enc==="utf16le"){
        if(i+1<bytes.length) result+=String.fromCharCode(bytes[i]|bytes[++i]<<8)
      }else result+=String.fromCharCode(bytes[i] & (enc==="ascii"?127:255))
    }
    return result
  }
  fill(value,start=0,end=this.length,enc) {
    if(typeof start==="string"){enc=start;start=0}
    if(typeof end==="string"){enc=end;end=this.length}
    if(!Number.isInteger(start)||!Number.isInteger(end)||start<0||end>this.length)throw new RangeError("Invalid fill range")
    if(typeof value==="number")return super.fill(value,start,end)
    const pattern=Buffer.from(value,enc)
    if(!pattern.length)return super.fill(0,start,end)
    for(let i=start;i<end;i++)this[i]=pattern[(i-start)%pattern.length]
    return this
  }
  copy(target,offset=0,start=0,end=this.length){
    if(offset>=target.length)return 0
    const data=this.subarray(start,Math.min(end,start+target.length-offset))
    target.set(data,offset)
    return data.length
  }
  write(value,offset=0,length,enc){
    if(typeof offset==="string"){enc=offset;offset=0}
    if(typeof length==="string"){enc=length;length=undefined}
    return Buffer.from(value,enc).copy(this,offset,0,length)
  }
  indexOf(value,offset=0,enc){
    if(typeof value==="number")return super.indexOf(value,offset)
    if(typeof offset==="string"){enc=offset;offset=0}
    const pattern=Buffer.from(value,enc)
    for(let i=offset<0?Math.max(0,this.length+offset):offset;i<=this.length-pattern.length;i++){
      if(pattern.every((v,j)=>this[i+j]===v))return i
    }
    return -1
  }
  includes(...args){return this.indexOf(...args)!==-1}
}
for (const [suffix,method,width] of [
  ["UInt8","Uint8",1],["Int8","Int8",1],["UInt16","Uint16",2],["Int16","Int16",2],
  ["UInt32","Uint32",4],["Int32","Int32",4],["Float","Float32",4],["Double","Float64",8],
  ["BigInt64","BigInt64",8],["BigUInt64","BigUint64",8]
]) {
  for(const order of width===1?[""]:["LE","BE"]) {
    const view=b=>new DataView(b.buffer,b.byteOffset,b.byteLength)
    const read=function(offset=0){return view(this)["get"+method](offset,order==="LE")}
    const write=function(v,offset=0){view(this)["set"+method](offset,v,order==="LE");return offset+width}
    for(const key of [suffix,suffix.replace("UInt","Uint")]) {
      Buffer.prototype["read"+key+order]=read
      Buffer.prototype["write"+key+order]=write
    }
  }
}
export const atob=s=>Buffer.from(String(s),"base64").toString("latin1")
export const btoa=s=>Buffer.from(String(s),"latin1").toString("base64")
export const SlowBuffer=size=>Buffer.alloc(Number(size))
export const constants={MAX_LENGTH:0xffffffff,MAX_STRING_LENGTH:0x1fffffe8}
Object.assign(globalThis,{Buffer,atob,btoa})


export class Blob {
  #data
  constructor(parts=[],opts={}){
    this.#data=Buffer.concat(parts.map(part=>part instanceof Blob?part.#data:
      ArrayBuffer.isView(part)?Buffer.from(part.buffer,part.byteOffset,part.byteLength):Buffer.from(part instanceof ArrayBuffer?part:String(part))))
    this.type=String(opts.type??"").toLowerCase()
  }
  get size(){return this.#data.length}
  async text(){return this.#data.toString()}
  async arrayBuffer(){return new Uint8Array(this.#data).buffer}
  async bytes(){return new Uint8Array(this.#data)}
  slice(a,b,type){return new Blob([this.#data.subarray(a,b)],{type})}
  stream(){
    const value=new Uint8Array(this.#data)
    return new ReadableStream({start(c){c.enqueue(value);c.close()}})
  }
}
export class File extends Blob {
  constructor(parts, name, options = {}) {
    if (arguments.length < 2) throw new TypeError("Expected file parts and name")
    super(Array.from(parts), options)
    Object.defineProperties(this,{
      name: {value:String(name).toWellFormed(),enumerable:true},
      lastModified: {value:Math.trunc(Number(options.lastModified ?? Date.now())),enumerable:true}
    })
  }
  get [Symbol.toStringTag]() { return "File" }
}
globalThis.Blob??=Blob
globalThis.File??=File

function asBytes(value) {
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return new Uint8Array(value)
  throw new TypeError("Expected an ArrayBuffer or view")
}
export const isAscii = value => asBytes(value).every(byte => byte < 128)
export function isUtf8(value) {
  const bytes = asBytes(value)
  try { new TextDecoder("utf-8", {fatal:true}).decode(bytes); return true }
  catch { return false }
}
export default {isAscii,isUtf8,Blob,File,Buffer,SlowBuffer,atob,btoa,constants}
