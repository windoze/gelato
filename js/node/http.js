import {EventEmitter} from "node:events"
import {Readable, Writable} from "node:stream"
import {Buffer} from "node:buffer"
import net from "node:net"
import tls from "node:tls"
import {host} from "gelato:node-internal"

export const METHODS=["GET","HEAD","OPTIONS","DELETE","POST","PUT","PATCH","TRACE","CONNECT"]
export const STATUS_CODES={100:"Continue",101:"Switching Protocols",200:"OK",201:"Created",202:"Accepted",204:"No Content",206:"Partial Content",301:"Moved Permanently",302:"Found",304:"Not Modified",307:"Temporary Redirect",308:"Permanent Redirect",400:"Bad Request",401:"Unauthorized",403:"Forbidden",404:"Not Found",405:"Method Not Allowed",413:"Payload Too Large",426:"Upgrade Required",500:"Internal Server Error",503:"Service Unavailable"}
const token=(value,name)=>value?.toLowerCase().split(",").some(t=>t.trim()===name)
const empty=Buffer.alloc(0)
function parseHead(buffer, response=false, limit=16384){
  let end=0
  while((end=Uint8Array.prototype.indexOf.call(buffer,13,end))!==-1){
    if(buffer[end+1]===10&&buffer[end+2]===13&&buffer[end+3]===10)break
    end++
  }
  if((end===-1?buffer.length:end+4)>limit)throw new Error("HTTP headers too large")
  if(end===-1)return null
  const meta=host("httpHead",buffer.subarray(0,end+4).toString("base64"),response)
  if(!meta||meta.offset!==end+4)throw new Error("Invalid HTTP headers")
  return meta
}

export class IncomingMessage extends Readable {
  constructor(message,socket){
    const reader=message.body?.getReader()
    super(socket?{}:{async read(){
      const chunk=await reader?.read()
      if(!chunk || chunk.done){this.complete=true;reader?.releaseLock();this.push(null)}
      else this.push(Buffer.from(chunk.value))
    }})
    this.socket=this.connection=socket
    this.headers=Object.create(null)
    this.rawHeaders=[]
    this.trailers={}
    for(const [name,value] of message.headers) {
      this.rawHeaders.push(name,value)
      const key=name.toLowerCase(),prev=this.headers[key]
      if(key==="set-cookie") (this.headers[key]??=[]).push(value)
      else if(prev===undefined)this.headers[key]=value
      else if(key==="content-length"||key==="host")throw new Error("Duplicate "+key)
      else this.headers[key]=prev+(key==="cookie"?"; ":", ")+value
    }
    this.httpVersion=socket?"1."+message.version:message.httpVersion
    ;[this.httpVersionMajor,this.httpVersionMinor]=(this.httpVersion||"1.1").split(".").map(Number)
    this.complete=false
    if(message.method){
      this.method=message.method
      this.url=message.path
    }else{
      this.statusCode=message.status??message.code
      this.statusMessage=message.statusText||message.reason||STATUS_CODES[this.statusCode]
    }
  }
  setTimeout(ms,fn){this.socket?.setTimeout(ms,fn);return this}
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
  appendHeader(name,value){
    if(this.headersSent)throw new Error("Headers already sent")
    for(const v of Array.isArray(value)?value:[value])this._headers.append(name,v)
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
  constructor(req){
    super()
    this.req=req
    this.socket=this.connection=req.socket
    this.shouldKeepAlive=req.httpVersion==="1.1"?!token(req.headers.connection,"close"):!!token(req.headers.connection,"keep-alive")
    this.on("error",()=>this.socket?.destroy())
  }
  writeHead(status,message,headers){
    this.statusCode=status
    if(typeof message==="object")headers=message
    else this.statusMessage=message
    for(const [k,v] of Object.entries(headers||{}))this.setHeader(k,v)
    this.flushHeaders()
    return this
  }
  writeContinue(){this.socket.write("HTTP/1.1 100 Continue\r\n\r\n")}
  flushHeaders(){
    const head=this._prepareHead()
    if(head)this.socket.write(head)
  }
  _prepareHead(){
    if(this.headersSent)return
    const code=this.statusCode,reason=this.statusMessage??STATUS_CODES[code]??""
    if(!Number.isInteger(code)||code<100||code>999||/[\r\n]/.test(reason))throw new Error("Invalid HTTP status")
    this._empty=this.req.method==="HEAD"||code<200||[204,205,304].includes(code)
    if(this.hasHeader("transfer-encoding"))this.removeHeader("content-length")
    this._chunked=!this._empty&&!this.hasHeader("content-length")&&this.req.httpVersion==="1.1"
    if(this._chunked)this.setHeader("transfer-encoding","chunked")
    else this.removeHeader("transfer-encoding")
    if(token(this.getHeader("connection"),"close")||(!this._chunked&&!this._empty&&!this.hasHeader("content-length")))
      this.shouldKeepAlive=false
    if(!this.shouldKeepAlive)this.setHeader("connection","close")
    let head="HTTP/1.1 "+code+" "+reason+"\r\n"
    for(const [k,v] of this._headers)head+=k+": "+v+"\r\n"
    this.headersSent=true
    return Buffer.from(head+"\r\n","latin1")
  }
  _write(chunk,enc,done){
    const head=this._prepareHead()
    if(this._empty||!chunk.length){
      if(head)this.socket.write(head,done)
      else done()
      return
    }
    if(this._chunked)chunk=Buffer.concat([Buffer.from(chunk.length.toString(16)+"\r\n"),chunk,Buffer.from("\r\n")])
    // Coalesce small responses without copying a large streaming body.
    if(head){
      if(chunk.length<=16384)chunk=Buffer.concat([head,chunk])
      else this.socket.write(head)
    }
    this.socket.write(chunk,done)
  }
  _final(done){
    this.flushHeaders()
    if(this._chunked)this.socket.write("0\r\n\r\n",done)
    else this.socket.write(empty,done)
  }
}

// Parse both ordinary requests and the body of a refused upgrade. Leave any
// pipelined bytes untouched, and never treat a successful upgrade as HTTP data.
class BodyReader {
  constructor(message,{response=false,emptyBody=false}={}){
    this.message=message
    const length=message.headers["content-length"], encoding=message.headers["transfer-encoding"]
    if(encoding!==undefined&&(encoding.toLowerCase()!=="chunked"||length!==undefined))throw new Error("Invalid transfer encoding")
    if(length!==undefined&&(!/^\d+$/.test(length)||!Number.isSafeInteger(+length)))throw new Error("Invalid content length")
    this.chunked=!!encoding
    this.untilClose=response&&!emptyBody&&!encoding&&length===undefined
    this.remaining=this.untilClose?Infinity:Number(length??0)
    this.phase=emptyBody?"complete":this.chunked?"size":"body"
  }
  consume(buffer,discard=false){
    while(true){
      if(this.phase==="size"){
        const i=buffer.indexOf("\r\n")
        if(i>8192||i<0&&buffer.length>8192)throw new Error("Chunk header too large")
        if(i<0)return buffer
        const size=buffer.toString("latin1",0,i).split(";")[0]
        if(!/^[a-f\d]+$/i.test(size)||!Number.isSafeInteger(parseInt(size,16)))throw new Error("Invalid chunk")
        this.remaining=parseInt(size,16)
        buffer=buffer.subarray(i+2)
        this.phase=this.remaining?"body":"trailers"
      }
      if(this.phase==="trailers"){
        const n=buffer.indexOf("\r\n")===0?0:buffer.indexOf("\r\n\r\n")
        if((n<0?buffer.length:n)>16384)throw new Error("Trailers too large")
        if(n<0)return buffer
        if(n)for(const line of buffer.toString("latin1",0,n).split("\r\n")){
          const i=line.indexOf(":")
          if(i>0)this.message.trailers[line.slice(0,i).toLowerCase()]=line.slice(i+1).trim()
        }
        buffer=buffer.subarray(n?n+4:2)
        this.phase="complete"
      }
      if(this.phase==="body"){
        if(this.remaining){
          if(!buffer.length)return buffer
          const part=buffer.subarray(0,Math.min(buffer.length,this.remaining))
          buffer=buffer.subarray(part.length)
          this.remaining-=part.length
          if(!discard&&!this.message.push(part)){
            this.message.socket.pause()
            return buffer
          }
          if(this.remaining)return buffer
        }
        this.phase=this.chunked?"delimiter":"complete"
      }
      if(this.phase==="delimiter"){
        if(buffer.length<2)return buffer
        if(buffer[0]!==13||buffer[1]!==10)throw new Error("Invalid chunk terminator")
        buffer=buffer.subarray(2)
        this.phase="size"
      }
      if(this.phase==="complete")return buffer
    }
  }
}

// Keep pipelined requests ordered. An upgrade transfers all subsequent bytes,
// including the unread head, to the application exactly once.
function serveSocket(server,socket) {
  let buffer=empty,req,res,body,phase="headers",active=false
  const clientError=error=>{
    if(!server.emit("clientError",error,socket))socket.destroy()
  }
  function data(bytes){
    buffer=buffer.length?Buffer.concat([buffer,bytes]):bytes
    drain()
  }
  function finish(){
    if(!req.complete){
      if(res.writableFinished){req.resume();socket.resume();drain()}
      return
    }
    if(!res.writableFinished)return
    if(!res.shouldKeepAlive||!server.listening||socket.readableEnded){
      phase="done"
      socket.end(()=>socket.destroy())
      return
    }
    req=res=body=null
    phase="headers"
    socket._httpIdle=true
    socket.setTimeout(server.keepAliveTimeout)
    socket.resume()
    drain()
  }
  function drain(){
    if(active)return
    active=true
    try {
      while(!socket.destroyed){
        if(phase==="headers"){
          const h=parseHead(buffer,false,server.maxHeaderSize)
          if(!h)return
          socket.setTimeout(0)
          socket._httpIdle=false
          buffer=buffer.subarray(h.offset)
          req=new IncomingMessage(h,socket)
          const headers=req.headers
          if(h.version===1&&!headers.host)throw new Error("Missing Host header")
          const upgrade=token(headers.connection,"upgrade")&&headers.upgrade
          if(upgrade||req.method==="CONNECT"){
            phase="detached"
            socket.pause()
            socket.off("data",data).off("end",end).off("timeout",expire).off("error",clientError)
            server._server._clients.delete(socket)
            socket.allowHalfOpen=false
            req.complete=true
            req.push(null)
            const event=req.method==="CONNECT"?"connect":"upgrade"
            if(!server.emit(event,req,socket,buffer))socket.destroy()
            return
          }
          body=new BodyReader(req)
          phase="body"
          res=new ServerResponse(req)
          res.once("finish",finish)
          req._read=()=>{if(phase==="body"){socket.resume();drain()}}
          if(headers.expect?.toLowerCase()==="100-continue")res.writeContinue()
          server.emit("request",req,res)
        }
        if(phase==="body"){
          buffer=body.consume(buffer,res.writableFinished)
          if(body.phase!=="complete")return
          phase="waiting"
          socket.pause()
          req.complete=true
          req.push(null)
          finish()
          if(phase==="headers")continue
        }
        return
      }
    }catch(e){clientError(e)}
    finally{active=false}
  }
  function end(){
    if(req&&!req.complete){req.aborted=true;req.emit("aborted");req.push(null)}
    if(!req||!req.complete||res.writableFinished)socket.end()
  }
  function expire(){socket.destroy()}
  socket._httpIdle=true
  socket.setTimeout(server.headersTimeout)
  socket.on("timeout",expire).on("error",clientError).on("end",end).on("data",data)
}

export class Server extends EventEmitter {
  listening=false
  keepAliveTimeout=5000
  headersTimeout=60000
  constructor(opts,listener){
    super()
    this.options=typeof opts==="object"&&opts||{}
    this.maxHeaderSize=this.options.maxHeaderSize||16384
    listener=typeof opts==="function"?opts:listener
    if(listener)this.on("request",listener)
  }
  listen(port,hostname,cb){
    if(typeof hostname==="function"){cb=hostname;hostname=undefined}
    if(typeof port==="object"){hostname=port.host;port=port.port}
    if(cb)this.once("listening",cb)
    const accept=socket=>{
      this.emit("connection",socket)
      serveSocket(this,socket)
    }
    const server=this._server=this.options.tls?
      tls.createServer({...this.options.tls,allowHalfOpen:true},accept):
      net.createServer({allowHalfOpen:true},accept)
    server.on("close",()=>this.emit("close"))
    server.on("error",e=>{this.listening=false;this.emit("error",e)})
    server.on("listening",()=>this.emit("listening"))
    server.listen(port??0,hostname||"127.0.0.1")
    this.listening=server.listening
    return this
  }
  address(){return this._server?.address()??null}
  close(cb){
    if(cb)this.once("close",cb)
    this.listening=false
    this._server?.close()
    this.closeIdleConnections()
    return this
  }
  closeIdleConnections(){for(const s of this._server?._clients||[])if(s._httpIdle)s.destroy()}
  closeAllConnections(){for(const s of this._server?._clients||[])s.destroy()}
  ref(){this._server?.ref();return this}
  unref(){this._server?.unref();return this}
}
export const createServer=(opts,listener)=>new Server(opts,listener)

// The fetch transport owns its connection pool. Track active requests here
// so destroying an Agent also cancels requests without a JS Socket.
export class Agent extends EventEmitter {
  constructor(options={}) {
    super()
    this.options={...options}
    this.keepAlive=!!options.keepAlive
    this.maxSockets=options.maxSockets??Infinity
    this.maxFreeSockets=options.maxFreeSockets??256
    this.maxTotalSockets=options.maxTotalSockets??Infinity
    this.sockets=Object.create(null)
    this.freeSockets=Object.create(null)
    this.requests=Object.create(null)
    this._active=new Set()
  }
  get protocol(){ return "http:" }
  get defaultPort(){ return 80 }
  getName({host,hostname,port,localAddress,family}={}) {
    return [host||hostname||"localhost",port||this.defaultPort,localAddress||"",family].slice(0,family?4:3).join(":")
  }
  createConnection(options,callback) { return net.connect(options,callback) }
  destroy() {
    for (const request of this._active) request.abort()
    this._active.clear()
    for (const sockets of [this.sockets,this.freeSockets])
      for (const list of Object.values(sockets)) for (const socket of list) socket.destroy()
  }
}
export const globalAgent = new Agent({keepAlive:true})

export class ClientRequest extends OutgoingMessage {
  _chunks=[]
  constructor(input,opts,callback,protocol="http:"){
    super()
    if(typeof opts==="function"){callback=opts;opts={}}
    if(typeof input==="string"||input instanceof URL){this.url=String(input)}
    else{
      opts={...input,...opts}
      this.url=(opts.protocol||protocol)+"//"+(opts.hostname||opts.host||"localhost")+(opts.port?":"+opts.port:"")+(opts.method?.toUpperCase()==="CONNECT"?"/":opts.path||"/")
    }
    this._options=opts||{}
    this.agent=opts?.agent??globalAgent
    this.method=(opts?.method||"GET").toUpperCase()
    if(!/^[A-Z0-9_-]+$/.test(this.method))throw new TypeError("Invalid HTTP method")
    this._headers=new Headers(opts?.headers)
    this._controller=new AbortController()
    this.signal=opts?.signal ? AbortSignal.any([opts.signal,this._controller.signal]) : this._controller.signal
    if(callback)this.once("response",callback)
  }
  abort(){
    if(this._controller.signal.aborted)return
    this._controller.abort()
    this.socket?.destroy()
    this.emit("abort")
  }
  _write(chunk,encoding,cb){this._chunks.push(chunk);cb()}
  _upgrade(done){
    const url=new URL(this.url)
    const hostname=url.hostname.replace(/^\[|\]$/g,"")
    const secure=url.protocol==="https:"
    const connect={host:hostname,port:Number(url.port||(secure?443:80)),ca:this._options.ca,servername:this._options.servername||hostname}
    const target=this.method==="CONNECT"?this._options.path||url.host:this._options.path??url.pathname+url.search
    if(/[^\x21-\x7e]/.test(target))throw new TypeError("Invalid HTTP request target")
    const socket=this.socket=secure?tls.connect(connect):net.connect(connect)
    let buffer=empty,body
    const fail=e=>this.destroy(e)
    const cancel=()=>socket.destroy(this.signal.reason)
    const detach=()=>{
      socket.off("data",data).off("end",end).off("error",fail)
      this.signal.removeEventListener("abort",cancel)
    }
    const finish=()=>{
      detach()
      body.message.complete=true
      body.message.push(null)
      socket.destroy()
    }
    const end=()=>{
      if(body?.untilClose)return finish()
      const error=new Error("Connection closed before the HTTP response completed")
      if(body){
        body.message.aborted=true
        body.message.emit("aborted")
        body.message.push(null)
      }
      socket.destroy(error)
    }
    const drain=()=>{
      try{
        while(!body){
          const h=parseHead(buffer,true,this._options.maxHeaderSize)
          if(!h)return
          const incoming=new IncomingMessage(h,socket)
          buffer=buffer.subarray(h.offset)
          if(h.code===101 || this.method==="CONNECT" && h.code>=200 && h.code<300){
            socket.pause()
            detach()
            incoming.complete=true
            incoming.push(null)
            if(!this.emit(this.method==="CONNECT"?"connect":"upgrade",incoming,socket,buffer))socket.destroy()
            return
          }
          if(h.code<200){
            if(h.code===100)this.emit("continue")
            this.emit("information",incoming)
            continue
          }
          body=new BodyReader(incoming,{response:true,emptyBody:this.method==="HEAD"||[204,304].includes(h.code)})
          incoming._read=()=>{if(!incoming.complete){socket.resume();drain()}}
          if(!this.emit("response",incoming))incoming.resume()
        }
        buffer=body.consume(buffer)
        if(body.phase==="complete")finish()
      }catch(e){socket.destroy(e)}
    }
    const data=chunk=>{
      buffer=buffer.length?Buffer.concat([buffer,chunk]):chunk
      drain()
    }
    socket.on("error",fail).on("end",end).on("data",data)
    socket.once("close",detach)
    if(this.signal.aborted)queueMicrotask(cancel)
    else this.signal.addEventListener("abort",cancel,{once:true})
    this.emit("socket",socket)
    let head=this.method+" "+target+" HTTP/1.1\r\n"
    if(!this.hasHeader("host"))this.setHeader("host",url.host)
    if(!this.hasHeader("connection")&&this.method!=="CONNECT")this.setHeader("connection","Upgrade")
    if(this._chunks.length&&!this.hasHeader("content-length"))
      this.setHeader("content-length",this._chunks.reduce((n,c)=>n+c.length,0))
    for(const [name,value] of this._headers)head+=name+": "+value+"\r\n"
    this.headersSent=true
    socket.write(Buffer.concat([Buffer.from(head+"\r\n","latin1"),...this._chunks]),done)
  }
  _final(done){
    if(this.hasHeader("upgrade")||this.method==="CONNECT")return this._upgrade(done)
    this.headersSent=true
    const body=this._chunks.length?Buffer.concat(this._chunks):undefined
    this.agent?._active?.add(this)
    fetch(this.url,{method:this.method,headers:this._headers,body,signal:this.signal,redirect:"manual"})
      .then(r=>this.emit("response",new IncomingMessage(r)),e=>this.emit("error",e))
      .finally(()=>this.agent?._active?.delete(this))
    done()
  }
}
export const request=(...args)=>new ClientRequest(...args)
export const get=(...args)=>request(...args).end()
export default {Agent,globalAgent,createServer,request,get,Server,IncomingMessage,ServerResponse,ClientRequest,STATUS_CODES,METHODS}
