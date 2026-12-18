import {asyncFile,host,subscribe,control,release,ref,jobError} from "gelato:node-internal"
import {Buffer} from "node:buffer"
import {fileURLToPath} from "node:url"
import {EventEmitter} from "node:events"
import {join,basename} from "node:path"
import {Readable, Writable} from "node:stream"

export let constants={F_OK:0,R_OK:4,W_OK:2,X_OK:1,COPYFILE_EXCL:1}
export let {F_OK,R_OK,W_OK,X_OK}=constants
function path(value) {
  if(value instanceof URL)return fileURLToPath(value)
  if(Buffer.isBuffer(value))value=value.toString()
  if(typeof value!=="string" || value.includes("\0"))throw new TypeError("Expected a file path")
  return value
}
const encoding=opts=>typeof opts==="string"?opts:opts?.encoding
const output=(s,opts)=>encoding(opts)==="buffer"?Buffer.from(s):s
function mode(m){return typeof m==="string"?parseInt(m,8):m}
export class Dirent {
  constructor(data,parentPath){Object.assign(this,data);this.parentPath=parentPath}
  isDirectory(){return this.directory}
  isFile(){return this.file}
  isSymbolicLink(){return this.link}
  isBlockDevice(){return (this.mode & 0xf000)===0x6000}
  isCharacterDevice(){return (this.mode & 0xf000)===0x2000}
  isFIFO(){return (this.mode & 0xf000)===0x1000}
  isSocket(){return (this.mode & 0xf000)===0xc000}
}
export class Stats extends Dirent {
  constructor(data,opts){
    super(data)
    for(const k of ["atime","ctime","mtime","birthtime"]) this[k]=new Date(data[k+"Ms"])
    if(opts?.bigint) for(const key in data) if(typeof data[key]==="number")this[key]=BigInt(Math.trunc(data[key]))
  }
}
export function readFileSync(file,opts){
  opts?.signal?.throwIfAborted()
  const data=Buffer.from(file===0?host("readStdin"):host("readFile",path(file)),"base64")
  return encoding(opts)?data.toString(encoding(opts)):data
}
function writeData(file,data,opts,flag){
  opts?.signal?.throwIfAborted()
  const bytes=ArrayBuffer.isView(data)?Buffer.from(data.buffer,data.byteOffset,data.byteLength):Buffer.from(data,encoding(opts))
  if(file===1||file===2)host(file===1?"stdout":"stderr",bytes.toString("base64"))
  else host("writeFile",path(file),bytes.toString("base64"),opts?.flag||flag,mode(opts?.mode))
}
export function writeFileSync(file,data,opts){writeData(file,data,opts,"w")}
export function appendFileSync(file,data,opts){writeData(file,data,opts,"a")}
export function mkdirSync(file,opts){
  const recursive=!!opts?.recursive
  const dir=path(file)
  const created=recursive && !existsSync(dir)
  host("mkdir",dir,recursive,mode(typeof opts==="object"?opts.mode:opts))
  if(created)return dir
}
export function mkdtempSync(prefix,opts){return output(host("mkdtemp",path(prefix)),opts)}
export function readdirSync(file,opts){
  const dir=path(file),results=[]
  function visit(folder,prefix){
    for(const row of host("readdir",folder)){
      const relative=join(prefix,row.name)
      const name=output(row.name,opts)
      results.push(opts?.withFileTypes?new Dirent({...row,name},folder):output(relative,opts))
      if(opts?.recursive && row.directory)visit(join(folder,row.name),relative)
    }
  }
  visit(dir,"")
  return results
}
function stats(op,p,opts){
  try{return new Stats(host(op,path(p)),opts)}
  catch(e){if(e.code!=="ENOENT"||opts?.throwIfNoEntry!==false)throw e}
}
export let statSync=(p,o)=>stats("stat",p,o),lstatSync=(p,o)=>stats("lstat",p,o)
export function accessSync(p,flags=F_OK){host("access",path(p),flags)}
export function existsSync(p){try{accessSync(p);return true}catch{return false}}
export function renameSync(a,b){host("rename",path(a),path(b))}
export function copyFileSync(a,b,flags=0){host("copyFile",path(a),path(b),!!(flags&1))}
export function unlinkSync(p){host("unlink",path(p))}
export function rmSync(p,opts){
  try{host("rm",path(p),!!opts?.recursive)}
  catch(e){if(!opts?.force || e.code!=="ENOENT")throw e}
}
export function rmdirSync(p,opts){if(opts?.recursive)rmSync(p,opts);else host("rmdir",path(p))}
export function truncateSync(p,n=0){host("truncate",path(p),n)}
export function realpathSync(p,opts){return output(host("realpath",path(p)),opts)}
realpathSync.native=realpathSync
export function readlinkSync(p,opts){return output(host("readlink",path(p)),opts)}
export function symlinkSync(src,dest){host("symlink",path(src),path(dest))}
export function linkSync(src,dest){host("link",path(src),path(dest))}
export function chmodSync(p,m){host("chmod",path(p),mode(m))}
function checkSignal(signal) {
  if (signal?.aborted) throw Object.assign(new Error("The operation was aborted"), {name:"AbortError", code:"ABORT_ERR", cause:signal.reason})
}
function decoded(data, opts) {
  const b = Buffer.from(data,"base64")
  return encoding(opts) ? b.toString(encoding(opts)) : b
}
function bytes(data, opts) {
  return (ArrayBuffer.isView(data) ? Buffer.from(data.buffer,data.byteOffset,data.byteLength)
    : Buffer.from(data,encoding(opts))).toString("base64")
}
async function asyncRead(p,opts) {
  checkSignal(opts?.signal)
  if (p instanceof FileHandle) return p.readFile(opts)
  const data = await (p===0 ? asyncFile("readStdin") : asyncFile("readFile", path(p)))
  checkSignal(opts?.signal)
  return decoded(data,opts)
}
async function asyncWrite(p,data,opts,flag) {
  checkSignal(opts?.signal)
  if (p instanceof FileHandle) return p.writeFile(data,opts)
  const raw = bytes(data,opts)
  if (p===1 || p===2) await asyncFile(p===1?"stdout":"stderr",raw)
  else await asyncFile("writeFile",path(p),raw,opts?.flag||flag,mode(opts?.mode))
  checkSignal(opts?.signal)
}
async function asyncStat(op,p,opts) {
  try {return new Stats(await asyncFile(op,path(p)),opts)}
  catch(e) {if (e.code!=="ENOENT" || opts?.throwIfNoEntry!==false) throw e}
}
async function asyncDir(p,opts) {
  const result=[]
  async function visit(dir,prefix) {
    for (const row of await asyncFile("readdir",dir)) {
      const relative=join(prefix,row.name)
      result.push(opts?.withFileTypes ? new Dirent({...row,name:output(row.name,opts)},dir) : output(relative,opts))
      if (row.directory && opts?.recursive) await visit(join(dir,row.name),relative)
    }
  }
  await visit(path(p),"")
  return result
}
class FileHandle {
  constructor(id) {this.fd=id}
  async close() {if(this.fd>=0){const id=this.fd; this.fd=-1; await asyncFile("fdClose",id)}}
  [Symbol.asyncDispose]() {return this.close()}
  async stat(o) {return new Stats(await asyncFile("fdStat",this.fd),o)}
  async truncate(length=0) {await asyncFile("fdTruncate",this.fd,length)}
  async sync() {await asyncFile("fdSync",this.fd)}
  async readFile(opts) {return decoded(await asyncFile("fdReadFile",this.fd),opts)}
  async writeFile(data,opts) {await asyncFile("fdWrite",this.fd,bytes(data,opts))}
  async read(buffer=Buffer.alloc(16384),offset=0,length=buffer.byteLength-offset,position=null) {
    if(typeof offset==="object") {
      const opts=offset
      offset=opts.offset??0;length=opts.length??buffer.byteLength-offset;position=opts.position??null
    }
    if(offset<0 || length<0 || offset+length>buffer.byteLength)throw new RangeError("Invalid read range")
    const chunk=decoded(await asyncFile("fdRead",this.fd,length,position))
    new Uint8Array(buffer.buffer,buffer.byteOffset,buffer.byteLength).set(chunk,offset)
    return {bytesRead:chunk.length,buffer}
  }
  async write(buffer,offset,length,position=null) {
    let data
    if(typeof buffer==="string"){position=offset??null;data=Buffer.from(buffer,length)}
    else {offset??=0;data=Buffer.from(buffer.buffer,buffer.byteOffset+offset,length??buffer.byteLength-offset)}
    return {bytesWritten:await asyncFile("fdWrite",this.fd,bytes(data),position),buffer}
  }
}
export let promises={
  constants,
  open:async(p,flags="r",m)=>new FileHandle(await asyncFile("open",path(p),flags,mode(m))),
  access:async(p,f=F_OK)=>{await asyncFile("access",path(p),f)},
  appendFile:(p,d,o)=>asyncWrite(p,d,o,"a"),
  chmod:async(p,m)=>{await asyncFile("chmod",path(p),mode(m))},
  copyFile:async(a,b,f=0)=>{await asyncFile("copyFile",path(a),path(b),!!(f&1))},
  link:async(a,b)=>{await asyncFile("link",path(a),path(b))},
  lstat:(p,o)=>asyncStat("lstat",p,o),
  mkdir:async(p,o)=>{
    const dir=path(p), recursive=!!o?.recursive
    const newDir=await asyncFile("mkdir",dir,recursive,mode(typeof o==="object"?o?.mode:o))
    if (newDir) return dir
  },
  mkdtemp:async(p,o)=>output(await asyncFile("mkdtemp",path(p)),o),
  readdir:asyncDir,
  readFile:asyncRead,
  readlink:async(p,o)=>output(await asyncFile("readlink",path(p)),o),
  realpath:async(p,o)=>output(await asyncFile("realpath",path(p)),o),
  rename:async(a,b)=>{await asyncFile("rename",path(a),path(b))},
  rm:async(p,o)=>{
    try{await asyncFile("rm",path(p),!!o?.recursive)}
    catch(e){if(!o?.force||e.code!=="ENOENT")throw e}
  },
  rmdir:async(p,o)=>{if(o?.recursive)return promises.rm(p,o);await asyncFile("rmdir",path(p))},
  stat:(p,o)=>asyncStat("stat",p,o),
  symlink:async(a,b)=>{await asyncFile("symlink",path(a),path(b))},
  truncate:async(p,n=0)=>{await asyncFile("truncate",path(p),n)},
  unlink:async(p)=>{await asyncFile("unlink",path(p))},
  writeFile:(p,d,o)=>asyncWrite(p,d,o,"w")
}

export function createReadStream(file,opts={}) {
  if (typeof opts==="string") opts={encoding:opts}
  const opened=promises.open(file,opts.flags||"r")
  let pos=opts.start??0
  const stream=new Readable({highWaterMark:opts.highWaterMark??65536,encoding:opts.encoding,async read(size){
    const handle=await opened
    const n=Math.min(size,(opts.end??Infinity)-pos+1)
    if(n<=0){await handle.close();this.push(null);return}
    const chunk=decoded(await asyncFile("fdRead",handle.fd,n,pos))
    pos+=chunk.length
    if(chunk.length)this.push(chunk)
    else {await handle.close();this.push(null)}
  }})
  stream.path=file
  opened.then(f=>stream.emit("open",f.fd),err=>stream.destroy(err))
  stream.once("close",()=>opened.then(f=>f.close(),()=>{}))
  return stream
}
export function createWriteStream(file,opts={}) {
  const opened=promises.open(file,opts.flags||"w",opts.mode)
  let pos=opts.start??null
  const stream=new Writable({highWaterMark:opts.highWaterMark,write(chunk,enc,cb){
    opened.then(f=>f.write(chunk,0,chunk.byteLength,pos)).then(({bytesWritten})=>{
      if(pos!=null)pos+=bytesWritten
      cb()
    },cb)
  },final(cb){opened.then(f=>f.close()).then(()=>cb(),cb)}})
  stream.path=file
  opened.then(f=>stream.emit("open",f.fd),err=>stream.destroy(err))
  stream.once("close",()=>opened.then(f=>f.close(),()=>{}))
  return stream
}
function callbackAPI(fn){
  return (...args)=>{
    const cb=args.pop()
    if(typeof cb!=="function")throw new TypeError("Expected a callback")
    fn(...args).then(value=>cb(null,value),error=>cb(error))
  }
}
export function exists(p,cb){promises.access(p).then(()=>cb(true),()=>cb(false))}
export let access=callbackAPI(promises.access)
export let appendFile=callbackAPI(promises.appendFile)
export let chmod=callbackAPI(promises.chmod)
export let copyFile=callbackAPI(promises.copyFile)
export let link=callbackAPI(promises.link)
export let lstat=callbackAPI(promises.lstat)
export let mkdir=callbackAPI(promises.mkdir)
export let mkdtemp=callbackAPI(promises.mkdtemp)
export let readdir=callbackAPI(promises.readdir)
export let readFile=callbackAPI(promises.readFile)
export let readlink=callbackAPI(promises.readlink)
export let realpath=callbackAPI(promises.realpath)
export let rename=callbackAPI(promises.rename)
export let rm=callbackAPI(promises.rm)
export let rmdir=callbackAPI(promises.rmdir)
export let stat=callbackAPI(promises.stat)
export let symlink=callbackAPI(promises.symlink)
export let truncate=callbackAPI(promises.truncate)
export let unlink=callbackAPI(promises.unlink)
export let writeFile=callbackAPI(promises.writeFile)
realpath.native=realpath
export function openSync(p,flags="r",m){return host("open",path(p),flags,mode(m))}
export function closeSync(fd){host("fdClose",fd)}
export function readSync(fd,b,offset=0,size=b.byteLength-offset,pos=null){
  if(typeof offset==="object"){
    const opts=offset
    offset=opts.offset??0;size=opts.length??b.byteLength-offset;pos=opts.position??null
  }
  if(offset<0 || size<0 || offset+size>b.byteLength)throw new RangeError("Invalid read range")
  const chunk=decoded(host("fdRead",fd,size,pos))
  new Uint8Array(b.buffer,b.byteOffset,b.byteLength).set(chunk,offset)
  return chunk.length
}
export function writeSync(fd,data,offset,length,position){
  let bytes
  if(typeof data==="string"){
    position=offset
    bytes=Buffer.from(data,length??"utf8")
  } else {
    if(!ArrayBuffer.isView(data))throw new TypeError("Expected a string or ArrayBuffer view")
    if(typeof offset==="object"&&offset!==null)({offset,length,position}=offset)
    offset??=0
    length??=data.byteLength-offset
    if(!Number.isInteger(offset)||!Number.isInteger(length)||offset<0||length<0||offset+length>data.byteLength)
      throw new RangeError("Invalid write range")
    bytes=Buffer.from(data.buffer,data.byteOffset+offset,length)
  }
  if(position!=null&&(!Number.isSafeInteger(position)||position<0))throw new RangeError("Invalid position")
  if(fd===1||fd===2){host(fd===1?"stdout":"stderr",bytes.toString("base64"));return bytes.length}
  return host("fdWrite",fd,bytes.toString("base64"),position)
}
export function statfsSync(file,opts){
  const info=host("statfs",path(file))
  if(opts?.bigint)for(const key of Object.keys(info))info[key]=BigInt(info[key])
  return info
}
export function fstatSync(fd,opts){return new Stats(host("fdStat",fd),opts)}
export let open=callbackAPI(async(...args)=>(await promises.open(...args)).fd)
export let close=callbackAPI(async fd=>{await asyncFile("fdClose",fd)})
export let fstat=callbackAPI(async(fd,o)=>new Stats(await asyncFile("fdStat",fd),o))
export function read(fd,...args){
  const cb=args.pop()
  new FileHandle(fd).read(...args).then(({bytesRead,buffer})=>cb(null,bytesRead,buffer),cb)
}
export function write(fd,...args){
  const cb=args.pop()
  new FileHandle(fd).write(...args).then(({bytesWritten,buffer})=>cb(null,bytesWritten,buffer),cb)
}

// watchFile 的接口要求周期性比较 Stats，watch 则交给原生事件后端。
const watched=new Map()
class Watcher extends EventEmitter {
  constructor(ms,scan) {
    super()
    const tick=async()=>{
      try{await scan(this)}
      catch(e){if(!this.closed)this.emit("error",e)}
      if(!this.closed)this.timer=setTimeout(tick,ms)
    }
    tick()
  }
  close(){
    if(this.closed)return
    this.closed=true
    clearTimeout(this.timer)
    this.emit("close")
  }
}
export function watchFile(file,opts,fn){
  if(typeof opts==="function"){fn=opts;opts={}}
  const dir=path(file)
  let w=watched.get(dir)
  if(!w){
    let previous,first=true
    w=new Watcher(opts?.interval??5007,async self=>{
      const s=await promises.stat(dir,{throwIfNoEntry:false})||new Stats({mtimeMs:0,size:0,nlink:0})
      if(!self.closed&&((first&&!s.nlink)||(!first&&(s.mtimeMs!==previous.mtimeMs||s.size!==previous.size||s.nlink!==previous.nlink))))
        self.emit("change",s,previous||s)
      previous=s
      first=false
    })
    watched.set(dir,w)
    w.once("close",()=>watched.delete(dir))
  }
  w.on("change",fn)
  return w
}
export function unwatchFile(file,fn){
  const w=watched.get(path(file))
  if(!w)return
  if(fn)w.off("change",fn)
  if(!fn || !w.listenerCount("change"))w.close()
}
class FSWatcher extends EventEmitter {
  constructor(file, opts) {
    super()
    this.closed = false
    this._signal = opts.signal
    this._abort = () => this.close()
    if (opts.signal?.aborted) {
      queueMicrotask(this._abort)
      return
    }
    const [id] = host("submit","watch",{path:file,recursive:!!opts.recursive})
    this._id = subscribe(id,(kind,data)=>{
      if (this.closed) return
      if (kind === "fs") this.emit("change",data[0],output(data[1],opts))
      if (kind === "error") {
        this.close()
        this.emit("error",jobError(data,"watch",file))
      }
    })
    opts.signal?.addEventListener("abort",this._abort,{once:true})
    if (opts.persistent===false) this.unref()
  }
  ref(){ref(this._id);return this}
  unref(){ref(this._id,false);return this}
  close(){
    if(this.closed)return
    this.closed=true
    this._signal?.removeEventListener("abort",this._abort)
    if(this._id!==undefined){control(this._id,"close");release(this._id)}
    queueMicrotask(()=>this.emit("close"))
  }
}

export function watch(file,opts,fn) {
  if(typeof opts==="function"){fn=opts;opts={}}
  if(typeof opts==="string")opts={encoding:opts}
  const watcher=new FSWatcher(path(file),opts??{})
  if(fn)watcher.on("change",fn)
  return watcher
}

// 在调用时订阅，避免在第一次 next() 前丢失事件。
promises.watch=function(file,opts={}) {
  const queue=[],pending=[]
  let stopped=false, error
  const w=watch(file,opts,(eventType,filename)=>{
    const value={eventType,filename}
    if(pending.length)pending.shift().resolve({value,done:false})
    else if(queue.length>=(opts.maxQueue??2048)) {
      if(opts.overflow==="throw")finish(new Error("File watcher queue overflow"))
      else {queue.shift();queue.push(value)}
    } else queue.push(value)
  })
  function finish(e) {
    if(stopped)return
    stopped=true
    error=e
    queue.length=0
    w.close()
    for(const p of pending.splice(0))e?p.reject(e):p.resolve({done:true})
  }
  w.on("error",finish)
  w.on("close",()=>finish(opts.signal?.aborted ? Object.assign(new Error("Watch aborted"),{name:"AbortError",code:"ABORT_ERR"}) : undefined))
  return {
    [Symbol.asyncIterator](){return this},
    async next(){
      if(error)throw error
      if(stopped)return {done:true}
      if(queue.length)return {value:queue.shift(),done:false}
      return new Promise((resolve,reject)=>pending.push({resolve,reject}))
    },
    async return(){finish();return {done:true}}
  }
}

const api={watch,watchFile,unwatchFile,
  open,openSync,close,closeSync,read,readSync,fstat,fstatSync,write,writeSync,statfsSync,
  constants,F_OK,R_OK,W_OK,X_OK,Dirent,Stats,promises,existsSync,exists,createReadStream,createWriteStream,
  access,accessSync,
  appendFile,appendFileSync,
  chmod,chmodSync,
  copyFile,copyFileSync,
  link,linkSync,
  lstat,lstatSync,
  mkdir,mkdirSync,
  mkdtemp,mkdtempSync,
  readdir,readdirSync,
  readFile,readFileSync,
  readlink,readlinkSync,
  realpath,realpathSync,
  rename,renameSync,
  rm,rmSync,
  rmdir,rmdirSync,
  stat,statSync,
  symlink,symlinkSync,
  truncate,truncateSync,
  unlink,unlinkSync,
  writeFile,writeFileSync
}
import {registerBuiltin} from "gelato:node-internal"
registerBuiltin(()=>{({watch,watchFile,unwatchFile,
  open,openSync,close,closeSync,read,readSync,fstat,fstatSync,write,writeSync,statfsSync,
  constants,F_OK,R_OK,W_OK,X_OK,Dirent,Stats,promises,existsSync,exists,createReadStream,createWriteStream,
  access,accessSync,
  appendFile,appendFileSync,
  chmod,chmodSync,
  copyFile,copyFileSync,
  link,linkSync,
  lstat,lstatSync,
  mkdir,mkdirSync,
  mkdtemp,mkdtempSync,
  readdir,readdirSync,
  readFile,readFileSync,
  readlink,readlinkSync,
  realpath,realpathSync,
  rename,renameSync,
  rm,rmSync,
  rmdir,rmdirSync,
  stat,statSync,
  symlink,symlinkSync,
  truncate,truncateSync,
  unlink,unlinkSync,
  writeFile,writeFileSync
}=api)})
export default api
