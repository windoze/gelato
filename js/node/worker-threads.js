import {host,system,subscribe,ref,release} from "gelato:node-internal"
import {EventEmitter} from "node:events"
import {serialize,deserialize} from "node:v8"
import {Readable} from "node:stream"
import {Buffer} from "node:buffer"
import {fileURLToPath} from "node:url"
import path from "node:path"

const spawnThread=globalThis.__gelatoSpawnWorker,stop=globalThis.__gelatoStopWorker
delete globalThis.__gelatoSpawnWorker
delete globalThis.__gelatoStopWorker
const pack=(value,list=[])=>{
  const seen=new Set()
  for(const item of list){
    if(!(item instanceof ArrayBuffer)||seen.has(item)||item.detached)throw new TypeError("Invalid transferable")
    seen.add(item)
  }
  const data=serialize(value).toString("base64")
  for(const item of seen)item.transfer(0)
  return data
}
const unpack=s=>deserialize(Buffer.from(s,"base64"))
export const threadId=system.worker?.threadId??0
export const isMainThread=threadId===0
export const workerData=isMainThread?null:unpack(system.worker.data)

export class MessagePort extends EventEmitter {
  _queue=[]
  _closed=false
  _started=false
  _ref=false
  _onmessage=null
  constructor(parent=false){
    super()
    if(parent){
      this._id=subscribe(threadId,(_,data)=>this._receive(unpack(data)))
      this.unref()
    }
  }
  set onmessage(fn){this._onmessage=fn;if(fn)this.start()}
  get onmessage(){return this._onmessage}
  on(name,fn){super.on(name,fn);if(name==="message")this.start();return this}
  once(name,fn){super.once(name,fn);if(name==="message")this.start();return this}
  off(name,fn){
    super.off(name,fn)
    if(name==="message"&&!this.listenerCount(name)&&!this._onmessage)this.unref()
    return this
  }
  _receive(value){
    if(this._closed)return
    this._queue.push(value)
    this._drain()
  }
  _drain(){
    if(this._started&&!this._scheduled){
      this._scheduled=true
      queueMicrotask(()=>{
        this._scheduled=false
        while(!this._closed && this._queue.length && (this.listenerCount("message")||this._onmessage)){
          const data=this._queue.shift()
          this.emit("message",data)
          this._onmessage?.({data,target:this})
        }
      })
    }
  }
  postMessage(value,list){
    if(this._closed)return
    const data=pack(value,list)
    if(this._id)host("workerReply",data)
    else this._other?._receive(unpack(data))
  }
  start(){this._started=true;this.ref();this._drain()}
  close(){
    if(this._closed)return
    this._closed=true
    if(this._id)release(this._id)
    this.emit("close")
  }
  ref(){this._ref=true;if(this._id)ref(this._id);return this}
  unref(){this._ref=false;if(this._id)ref(this._id,false);return this}
  hasRef(){return this._ref}
}
export class MessageChannel{
  constructor(){
    this.port1=new MessagePort()
    this.port2=new MessagePort()
    this.port1._other=this.port2
    this.port2._other=this.port1
  }
}
export const receiveMessageOnPort=port=>port._queue.length?{message:port._queue.shift()}:undefined
export const parentPort=isMainThread?null:new MessagePort(true)
export class Worker extends EventEmitter {
  constructor(file,opts={}){
    super()
    const entry=opts.eval?String(file):path.resolve(file instanceof URL?fileURLToPath(file):file)
    this.stdout=new Readable()
    this.stderr=new Readable()
    if(!opts.stdout)this.stdout.pipe(process.stdout,{end:false})
    if(!opts.stderr)this.stderr.pipe(process.stderr,{end:false})
    const id=host("workerNew",{stdout:true,stderr:true,env:opts.env??process.env,execArgv:opts.execArgv??process.execArgv,data:pack(opts.workerData,opts.transferList),argv:opts.argv?.map(String)})
    this.threadId=id
    this._exit=new Promise(resolve=>{this._resolve=resolve})
    subscribe(id,(kind,data)=>{
      if(kind==="stdout"||kind==="stderr")this[kind].push(Buffer.from(data,"base64"))
      else if(kind==="message")this.emit("message",unpack(data))
      else if(kind==="online")this.emit("online")
      else if(kind==="workerError")this.emit("error",new Error(data))
      else if(kind==="exit"){
        this.stdout.push(null)
        this.stderr.push(null)
        release(id)
        stop(id,true)
        this.threadId=-1
        this._resolve(data)
        this.emit("exit",data)
      }
    })
    try{spawnThread(id,entry,!!opts.eval)}
    catch(e){release(id);host("workerCancel",id);throw e}
  }
  postMessage(value,list){if(this.threadId!==-1)host("workerSend",this.threadId,pack(value,list))}
  terminate(){if(this.threadId!==-1)stop(this.threadId,false);return this._exit}
  ref(){ref(this.threadId);return this}
  unref(){ref(this.threadId,false);return this}
}
export default {Worker,MessageChannel,MessagePort,receiveMessageOnPort,threadId,isMainThread,workerData,parentPort}
