import {EventEmitter} from "node:events"
import {Readable,Writable} from "node:stream"
import {Buffer} from "node:buffer"

export const METHODS=["GET","HEAD","OPTIONS","DELETE","POST","PUT","PATCH","CONNECT","TRACE"]
export const STATUS_CODES={200:"OK",201:"Created",202:"Accepted",204:"No Content",301:"Moved Permanently",302:"Found",304:"Not Modified",400:"Bad Request",401:"Unauthorized",403:"Forbidden",404:"Not Found",405:"Method Not Allowed",500:"Internal Server Error",503:"Service Unavailable"}

export class IncomingMessage extends Readable {
  constructor(message){
    const reader=message.body?.getReader()
    super({async read(){
      const chunk=await reader?.read()
      if(!chunk || chunk.done){this.complete=true;reader?.releaseLock();this.push(null)}
      else this.push(Buffer.from(chunk.value))
    }})
    this.headers=Object.fromEntries(message.headers)
    this.rawHeaders=[...message.headers].flat()
    this.httpVersion=message.httpVersion
    this.complete=false
    if(message.method){
      const url=new URL(message.url)
      this.method=message.method
      this.url=url.pathname+url.search
    }else{
      this.statusCode=message.status
      this.statusMessage=message.statusText||STATUS_CODES[message.status]
    }
  }
}

class OutgoingMessage extends Writable {
  _headers=new Headers()
  headersSent=false
  setHeader(name,value){
    if(this.headersSent)throw new Error("Headers already sent")
    if(Array.isArray(value)){
      this._headers.delete(name)
      for(const v of value)this._headers.append(name,v)
    }else this._headers.set(name,value)
    return this
  }
  getHeader(name){return this._headers.get(name)??undefined}
  getHeaders(){return Object.fromEntries(this._headers)}
  getHeaderNames(){return [...this._headers.keys()]}
  hasHeader(name){return this._headers.has(name)}
  removeHeader(name){this._headers.delete(name)}
}
export class ServerResponse extends OutgoingMessage {
  statusCode=200
  constructor(req,resolve,reject){
    super()
    this.req=req
    this._resolve=resolve
    this.on("error",e=>this.headersSent?this._controller?.error(e):reject(e))
  }
  writeHead(status,message,headers){
    this.statusCode=status
    if(typeof message==="object")headers=message
    else this.statusMessage=message
    for(const [k,v] of Object.entries(headers||{}))this.setHeader(k,v)
    this.flushHeaders()
    return this
  }
  flushHeaders(){
    if(this.headersSent)return
    const empty=this.req.method==="HEAD"||[204,205,304].includes(this.statusCode)
    const body=empty?null:new ReadableStream({start:c=>{this._controller=c}})
    this._resolve(new Response(body,{status:this.statusCode,headers:this._headers}))
    this.headersSent=true
  }
  _write(chunk,enc,done){this.flushHeaders();this._controller?.enqueue(chunk);done()}
  _final(done){this.flushHeaders();this._controller?.close();done()}
}
export class Server extends EventEmitter {
  listening=false
  constructor(opts,listener){
    super()
    this.options=typeof opts==="function"?{}:opts||{}
    listener=typeof opts==="function"?opts:listener
    if(listener)this.on("request",listener)
  }
  listen(port,hostname,cb){
    if(typeof hostname==="function"){cb=hostname;hostname=undefined}
    if(typeof port==="object"){hostname=port.host;port=port.port}
    if(cb)this.once("listening",cb)
    this._server=Gelato.serve({port:Number(port??0),hostname:hostname||"127.0.0.1",tls:this.options.tls,http2:false,
      fetch:req=>new Promise((resolve,reject)=>{
        const incoming=new IncomingMessage(req)
        const response=new ServerResponse(incoming,resolve,reject)
        this.emit("request",incoming,response)
      })})
    this.listening=true
    queueMicrotask(()=>this.emit("listening"))
    return this
  }
  address(){
    if(!this.listening)return null
    const {port,hostname:address}=this._server
    return {port,address,family:address.includes(":")?"IPv6":"IPv4"}
  }
  close(cb){
    if(cb)this.once("close",cb)
    this.listening=false
    Promise.resolve(this._server?.stop()).then(()=>this.emit("close"),e=>this.emit("error",e))
    return this
  }
  closeAllConnections(){this._server?.stop(true)}
}
export const createServer=(opts,listener)=>new Server(opts,listener)

export class ClientRequest extends OutgoingMessage {
  _chunks=[]
  constructor(input,opts,callback,protocol="http:"){
    super()
    if(typeof opts==="function"){callback=opts;opts={}}
    if(typeof input==="string"||input instanceof URL){this.url=String(input)}
    else{
      opts={...input,...opts}
      this.url=(opts.protocol||protocol)+"//"+(opts.hostname||opts.host||"localhost")+(opts.port?":"+opts.port:"")+(opts.path||"/")
    }
    this.method=opts?.method||"GET"
    this._headers=new Headers(opts?.headers)
    this._controller=new AbortController()
    this.signal=opts?.signal||this._controller.signal
    if(callback)this.once("response",callback)
  }
  abort(){this._controller.abort();this.emit("abort")}
  _write(chunk,encoding,cb){this._chunks.push(chunk);cb()}
  _final(done){
    this.headersSent=true
    const body=this._chunks.length?Buffer.concat(this._chunks):undefined
    fetch(this.url,{method:this.method,headers:this._headers,body,signal:this.signal,redirect:"manual"})
      .then(r=>this.emit("response",new IncomingMessage(r)),e=>this.emit("error",e))
    done()
  }
}
export const request=(...args)=>new ClientRequest(...args)
export const get=(...args)=>request(...args).end()
export default {createServer,request,get,Server,IncomingMessage,ServerResponse,ClientRequest,STATUS_CODES,METHODS}
