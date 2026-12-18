import { EventEmitter } from "node:events"
import { Buffer } from "node:buffer"
import { StringDecoder } from "node:string_decoder"

export class Stream extends EventEmitter {
  destroyed=false
  destroy(error){
    if(this.destroyed)return this
    this.destroyed=true
    this._wake?.()
    if(error){this.errored=error;this.emit("error",error)}
    this.emit("close")
    return this
  }
}
export class Readable extends Stream {
  _queue=[]
  _eof=false
  _reading=false
  _flowing=false
  readableEnded=false
  readable=true
  constructor(opts={}){
    super()
    const source=this
    this._readableState={
      get endEmitted(){return source.readableEnded},
      get ended(){return source._eof},
      get length(){return source.readableLength},
      get errorEmitted(){return !!source.errored}
    }
    this._object=!!(opts.objectMode||opts.readableObjectMode)
    this.readableHighWaterMark=opts.highWaterMark??(this._object?16:65536)
    if(opts.read)this._read=opts.read
    if(opts.encoding)this.setEncoding(opts.encoding)
  }
  static from(source,options={}){
    const iterable=typeof source==="string"||Buffer.isBuffer(source)?[source]:source
    const it=iterable[Symbol.asyncIterator]?.()||iterable[Symbol.iterator]()
    return new Readable({objectMode:true,...options,async read(){
      const item=await it.next()
      this.push(item.done?null:await item.value)
    }})
  }
  static fromWeb(stream,opts){return Readable.from(stream,{objectMode:false,...opts})}
  static toWeb(source){
    const it=source[Symbol.asyncIterator]()
    return new ReadableStream({async pull(c){
      const item=await it.next()
      if(item.done)c.close()
      else c.enqueue(item.value)
    },cancel(){source.destroy();return it.return?.()}})
  }
  setEncoding(enc){this._decoder=new StringDecoder(enc);return this}
  get readableLength(){return this._queue.reduce((n,c)=>n+(this._object?1:c.length),0)}
  push(value,enc){
    if(this._eof||this.destroyed)return false
    this._reading=false
    if(value===null){
      const rest=this._decoder?.end()
      if(rest)this._queue.push(rest)
      this._eof=true
    }else{
      if(!this._object && !Buffer.isBuffer(value))value=Buffer.from(value,enc)
      if(this._decoder)value=this._decoder.write(value)
      if(!this._decoder||value.length)this._queue.push(value)
    }
    this._wake?.()
    this._schedule()
    return !this._eof && this.readableLength<this.readableHighWaterMark
  }
  _request(){
    if(this._eof||this._reading||!this._read||this.destroyed)return
    this._reading=true
    try{Promise.resolve(this._read(this.readableHighWaterMark)).catch(e=>this.destroy(e))}
    catch(e){this.destroy(e)}
  }
  _schedule(){
    if(this._pending)return
    this._pending=true
    queueMicrotask(()=>{
      this._pending=false
      if(this.destroyed || this.readableEnded)return
      if(this._queue.length)this.emit("readable")
      while(this._flowing && this._queue.length)this.emit("data",this._queue.shift())
      if(!this._queue.length){
        if(this._eof){this.readableEnded=true;this.readable=false;this.emit("end")}
        else if(this._flowing || this._wake || this.listenerCount("readable"))this._request()
      }
    })
  }
  once(type,fn){
    super.once(type,fn)
    if(type==="data")this.resume()
    if(type==="readable")this._schedule()
    return this
  }
  on(type,fn){
    super.on(type,fn)
    if(type==="data")this.resume()
    if(type==="readable")this._schedule()
    return this
  }
  read(){const chunk=this._queue.shift()??null;this._schedule();if(chunk===null)this._request();return chunk}
  unshift(value,encoding){
    if(this.readableEnded)throw new Error("Unshift after end")
    if(value?.length)this._queue.unshift(this._object?value:Buffer.from(value,encoding))
    this._schedule()
    return this.readableLength<this.readableHighWaterMark
  }
  pause(){this._flowing=false;return this}
  resume(){this._flowing=true;this._schedule();return this}
  isPaused(){return !this._flowing}
  pipe(dest,opts={}){
    this._pipes??=new Set()
    const ready=()=>{
      if(!item.blocked)return
      item.blocked=false
      if(![...this._pipes].some(p=>p.blocked))this.resume()
    }
    const data=chunk=>{
      if(dest.write(chunk)===false){item.blocked=true;this.pause()}
    }
    const end=()=>{
      if(opts.end!==false && dest!==process.stdout && dest!==process.stderr)dest.end()
      unlink()
    }
    const unlink=()=>{
      if(!this._pipes.delete(item))return
      ready()
      this.off("data",data).off("end",end).off("close",unlink)
      dest.off?.("drain",ready)
      dest.off?.("close",unlink)
      dest.off?.("finish",unlink)
      dest.emit?.("unpipe",this)
    }
    const item={dest,unlink,blocked:false}
    dest.on?.("drain",ready)
    this._pipes.add(item)
    this.on("data",data).once("end",end).once("close",unlink)
    dest.once?.("close",unlink)
    dest.once?.("finish",unlink)
    dest.emit?.("pipe",this)
    return dest
  }
  unpipe(dest){
    for(const item of this._pipes??[]){
      if(!dest||item.dest===dest)item.unlink()
    }
    if(!this.listenerCount("data"))this.pause()
    return this
  }
  async *[Symbol.asyncIterator](){
    let error
    const fail=e=>{error=e;this._wake?.()}
    this.on("error",fail)
    try{
      while(true){
        if(error)throw error
        if(this._queue.length){yield this._queue.shift();continue}
        if(this._eof || this.destroyed)break
        await new Promise(resolve=>{this._wake=resolve;this._request()})
        this._wake=null
      }
      this._schedule()
    }finally{this.off("error",fail);if(!this._eof)this.destroy()}
  }
}

function writable(s,opts){
  s.writable=true
  s.writableCorked=0
  s._writableState={
    get length(){return s.writableLength},
    get finished(){return s.writableFinished},
    get ended(){return s.writableEnded},
    get errorEmitted(){return !!s.errored},
    get needDrain(){return !!s._drain}
  }
  s._writes=[]
  s._objectWrite=opts.objectMode||opts.writableObjectMode
  s.writableHighWaterMark=opts.highWaterMark??(s._objectWrite?16:65536)
  s.writableLength=0
  if(opts.write)s._write=opts.write
  if(opts.final)s._final=opts.final
}
export class Writable extends Stream {
  constructor(opts={}){super();writable(this,opts)}
  static fromWeb(stream){
    const writer=stream.getWriter()
    return new Writable({write(c,e,done){writer.write(c).then(()=>done(),done)},final(done){writer.close().then(()=>done(),done)}})
  }
  static toWeb(dest){
    return new WritableStream({write(c){return new Promise((resolve,reject)=>dest.write(c,e=>e?reject(e):resolve()))},
      close(){return new Promise(resolve=>dest.end(resolve))},abort(){dest.destroy()}})
  }
  write(chunk,enc,cb){
    if(this.writableEnded)throw new Error("write after end")
    if(typeof enc==="function"){cb=enc;enc=undefined}
    if(!this._objectWrite&&!Buffer.isBuffer(chunk))chunk=Buffer.from(chunk,enc)
    const size=this._objectWrite?1:chunk.length
    this.writableLength+=size
    const ok=this.writableLength<this.writableHighWaterMark
    if(!ok)this._drain=true
    this._writes.push({chunk,enc:enc||"utf8",size,cb})
    this._advance()
    return ok
  }
  _advance(){
    if(this._busy||this.destroyed||this.writableFinished||this.writableCorked)return
    const item=this._writes.shift()
    if(!item&&!this.writableEnded)return
    this._busy=true
    const done=err=>queueMicrotask(()=>{
      this._busy=false
      if(err){item?.cb?.(err);this.destroy(err);return}
      if(!item){
        this.writableFinished=true
        this.writable=false
        this.emit("finish")
        return
      }
      this.writableLength-=item.size
      item.cb?.()
      if(this._drain&&!this.writableLength){this._drain=false;this.emit("drain")}
      this._advance()
    })
    try{
      if(item)this._write(item.chunk,item.enc,done)
      else if(this._final)this._final(done)
      else done()
    }catch(e){done(e)}
  }
  cork(){this.writableCorked=(this.writableCorked||0)+1}
  uncork(){if(this.writableCorked && !--this.writableCorked)this._advance()}
  end(chunk,enc,cb){
    this.writableCorked=0
    if(typeof chunk==="function"){cb=chunk;chunk=null}
    if(typeof enc==="function"){cb=enc;enc=undefined}
    if(cb)this.once("finish",cb)
    if(chunk!=null)this.write(chunk,enc)
    this.writableEnded=true
    this._advance()
    return this
  }
}
export class Duplex extends Readable {
  constructor(opts={}){super(opts);writable(this,opts)}
}
for(const key of ["write","end","_advance","cork","uncork"])Object.defineProperty(Duplex.prototype,key,Object.getOwnPropertyDescriptor(Writable.prototype,key))
export class Transform extends Duplex {
  constructor(opts={}){
    super(opts)
    if(opts.transform)this._transform=opts.transform
    if(opts.flush)this._flush=opts.flush
  }
  _write(chunk,enc,done){
    this._transform(chunk,enc,(err,data)=>{if(data!=null)this.push(data);done(err)})
  }
  _final(done){
    const close=(err,data)=>{if(data!=null)this.push(data);this.push(null);done(err)}
    if(this._flush)this._flush(close)
    else close()
  }
}
export class PassThrough extends Transform {
  _transform(chunk,enc,cb){cb(null,chunk)}
}
export function finished(s,cb){
  const event=s.writable?"finish":"end"
  function cleanup(){s.off(event,end);s.off("error",fail)}
  function end(){cleanup();cb()}
  function fail(e){cleanup();cb(e)}
  if(s.writableFinished||s.readableEnded)queueMicrotask(end)
  else s.once(event,end).once("error",fail)
  return cleanup
}
export function pipeline(...items){
  const callback=items.pop()
  const streams=Array.isArray(items[0])?items[0]:items
  if(!streams[0].pipe)streams[0]=Readable.from(streams[0])
  let complete=false
  const done=error=>{
    if(complete)return
    complete=true
    for(const stream of streams){stream.off("error",done);if(error)stream.destroy()}
    callback(error)
  }
  for(const stream of streams)stream.once("error",done)
  streams.at(-1).once("finish",()=>done())
  return streams.reduce((src,dest)=>src.pipe(dest))
}
export const promises={
  pipeline:(...streams)=>new Promise((resolve,reject)=>pipeline(...streams,e=>e?reject(e):resolve())),
  finished:s=>new Promise((resolve,reject)=>finished(s,e=>e?reject(e):resolve()))
}
Object.assign(Stream,{Stream,Readable,Writable,Duplex,Transform,PassThrough,finished,pipeline,promises})
export default Stream
