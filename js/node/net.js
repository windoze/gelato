import {host,subscribe,control,release,ref,jobError} from "gelato:node-internal"
import {EventEmitter} from "node:events"
import {Duplex} from "node:stream"
import {Buffer} from "node:buffer"

export function isIPv4(value){
  return typeof value==="string" && value.split(".").length===4 &&
    value.split(".").every(x=>/^(0|[1-9]\d{0,2})$/.test(x)&&Number(x)<=255)
}
export function isIPv6(value){
  if(typeof value!=="string"||!value.includes(":"))return false
  try{return new URL("http://["+value.split("%")[0]+"]/").hostname.startsWith("[")}catch{return false}
}
export const isIP=value=>isIPv4(value)?4:isIPv6(value)?6:0

function options(args){
  const cb=typeof args.at(-1)==="function"?args.pop():undefined
  const opts=typeof args[0]==="object"?{...args[0]}:{port:Number(args.shift())}
  if(typeof args[0]==="string")opts.host=args.shift()
  if(typeof args[0]==="object")Object.assign(opts,args[0])
  opts.port=Number(opts.port??0)
  if(!Number.isInteger(opts.port)||opts.port<0||opts.port>65535)throw new RangeError("Invalid port")
  return [opts,cb]
}

export class Socket extends Duplex {
  bytesRead=0
  bytesWritten=0
  connecting=false
  pending=true
  constructor(opts={}){
    super(opts)
    this.allowHalfOpen=!!opts.allowHalfOpen
    this._tls=opts._tls
    this._onEvent=this._onEvent.bind(this)
  }
  _attach(id,info){
    this._id=subscribe(id,this._onEvent)
    if(info)this._connected(info)
    return this
  }
  _connected(info){
    this._local=info.local
    for(const k of ["address","port","family"]){
      const key=k[0].toUpperCase()+k.slice(1)
      this["local"+key]=info.local[k]
      this["remote"+key]=info.remote[k]
    }
    this.pending=this.connecting=false
    if(info.tls)this._secure(info.tls)
    this._resetTimeout()
  }
  connect(...args){
    const [opts,cb]=options(args)
    if(cb)this.once(this._tls?"secureConnect":"connect",cb)
    this.connecting=true
    const [id]=host("submit","connect",{port:opts.port,host:opts.host||"localhost",...this._tls})
    this._attach(id)
    if(opts.timeout)this.setTimeout(opts.timeout)
    if(opts.signal){
      const abort=()=>this.destroy(opts.signal.reason)
      if(opts.signal.aborted)queueMicrotask(abort)
      else opts.signal.addEventListener("abort",abort,{once:true})
    }
    return this
  }
  _onEvent(kind,data){
    if(this.destroyed)return
    this._resetTimeout()
    switch(kind){
      case "connect":
        this._connected(data)
        this.emit("connect")
        if(data.tls)this.emit("secureConnect")
        this.emit("ready")
        break
      case "data":{
        const chunk=Buffer.from(data,"base64")
        this.bytesRead+=chunk.length
        this._resumeRead=true
        if(this.push(chunk))this._read()
        break
      }
      case "eof":
        this.push(null)
        if(!this.allowHalfOpen&&!this.writableEnded)queueMicrotask(()=>{if(!this.writableEnded&&!this.destroyed)this.end()})
        break
      case "written":case "finish":{
        const done=this._done
        this._done=null
        done?.()
        break
      }
      case "error":this.destroy(jobError(data,"socket"));break
      case "close":queueMicrotask(()=>this.destroy());break
    }
  }
  _read(){
    if(this._resumeRead){this._resumeRead=false;control(this._id,"read")}
  }
  _write(chunk,enc,done){
    if(!Buffer.isBuffer(chunk))chunk=Buffer.from(chunk,enc)
    // Writable serializes writes. An empty barrier reaches here only after
    // all earlier writes have completed, so no transport round trip is needed.
    if(!chunk.byteLength)return done()
    this._done=done
    this.bytesWritten+=chunk.byteLength
    if(!control(this._id,"write",chunk.toBase64()))done(new Error("Socket closed"))
  }
  _final(done){
    this._done=done
    if(!control(this._id,"end"))done()
  }
  destroy(error){
    if(this.destroyed)return this
    this.connecting=false
    clearTimeout(this._timeout)
    if(this._id){control(this._id,"close");release(this._id)}
    return super.destroy(error)
  }
  setNoDelay(value=true){if(this._id)control(this._id,"noDelay",!!value);return this}
  destroySoon(){this.end();return this}
  address(){return this._local||{}}
  get readyState(){return this.connecting?"opening":this.destroyed?"closed":this.writableEnded?"readOnly":this.readableEnded?"writeOnly":"open"}
  setTimeout(ms,cb){this.timeout=ms;if(cb)this.once("timeout",cb);this._resetTimeout();return this}
  _resetTimeout(){
    clearTimeout(this._timeout)
    if(this.timeout>0)this._timeout=setTimeout(()=>this.emit("timeout"),this.timeout)
  }
  ref(){ref(this._id);return this}
  unref(){ref(this._id,false);return this}
}

export class Server extends EventEmitter {
  listening=false
  _clients=new Set()
  constructor(opts={},listener){
    super()
    if(typeof opts==="function"){listener=opts;opts={}}
    this.options=opts
    if(listener)this.on(opts._tls?"secureConnection":"connection",listener)
  }
  listen(...args){
    const [opts,cb]=options(args)
    if(this.listening)throw new Error("Server is already listening")
    if(cb)this.once("listening",cb)
    try{
      const [id,addr]=host("submit","listen",{host:opts.host||"0.0.0.0",port:opts.port,...this.options._tls})
      this._address=addr
      this._id=subscribe(id,(kind,data)=>{
        if(kind==="accept"){
          const socket=new (this.options.socketType||Socket)(this.options)._attach(data.id,data)
          this._clients.add(socket)
          socket.once("close",()=>{if(this._clients.delete(socket))this._checkClose()})
          this.emit(data.tls?"secureConnection":"connection",socket)
        }else if(kind==="handshakeError")this.emit("tlsClientError",new Error(data))
        else if(kind==="error")this.emit("error",jobError(data,"listen"))
        else if(kind==="close"){this._id=null;this._checkClose()}
      })
      this.listening=true
      queueMicrotask(()=>this.emit("listening"))
    }catch(e){queueMicrotask(()=>this.emit("error",e))}
    return this
  }
  address(){return this.listening?this._address:null}
  getConnections(cb){queueMicrotask(()=>cb(null,this._clients.size))}
  close(cb){
    if(cb)this.once("close",cb)
    this.listening=false
    if(this._id)control(this._id,"close")
    else queueMicrotask(()=>this._checkClose())
    return this
  }
  _checkClose(){if(!this.listening&&!this._id&&!this._clients.size)this.emit("close")}
  ref(){ref(this._id);return this}
  unref(){ref(this._id,false);return this}
}
export const createServer=(...args)=>new Server(...args)
export const connect=(...args)=>new Socket().connect(...args)
export const createConnection=connect
export default {isIPv4,isIPv6,isIP,Socket,Server,createServer,createConnection,connect}
