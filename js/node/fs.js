import {host} from "gelato:node-internal"
import {Buffer} from "node:buffer"
import {fileURLToPath} from "node:url"
import {join} from "node:path"
import {Readable, Writable} from "node:stream"

export const constants={F_OK:0,R_OK:4,W_OK:2,X_OK:1,COPYFILE_EXCL:1}
export const {F_OK,R_OK,W_OK,X_OK}=constants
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
export const statSync=(p,o)=>stats("stat",p,o),lstatSync=(p,o)=>stats("lstat",p,o)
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
export function createReadStream(p,opts={}){
  return new Readable({read(){
    const bytes=readFileSync(p).subarray(opts.start||0,opts.end===undefined?undefined:opts.end+1)
    const size=opts.highWaterMark||65536
    if(size<=0) throw new RangeError("Expected positive highWaterMark")
    for(let i=0;i<bytes.length;i+=size)this.push(bytes.subarray(i,i+size))
    this.push(null)
  },encoding:opts.encoding})
}
export function createWriteStream(p,opts={}){
  let first=true
  const write=(chunk,callback)=>{
    try{writeData(p,chunk,{...opts,flag:first?(opts.flags||"w"):"a"},"w");first=false;callback()}
    catch(e){callback(e)}
  }
  return new Writable({write(chunk,enc,cb){write(chunk,cb)},final(cb){if(first)write("",cb);else cb()}})
}

function callbackAPI(fn){
  return (...args)=>{
    const cb=args.pop()
    if(typeof cb!=="function")throw new TypeError("Expected a callback")
    queueMicrotask(()=>{
      let value
      try{value=fn(...args)}catch(e){cb(e);return}
      cb(null,value)
    })
  }
}
export function exists(p,cb){queueMicrotask(()=>cb(existsSync(p)))}
export const promises={
  constants,
  access:async(...args)=>accessSync(...args),
  appendFile:async(...args)=>appendFileSync(...args),
  chmod:async(...args)=>chmodSync(...args),
  copyFile:async(...args)=>copyFileSync(...args),
  link:async(...args)=>linkSync(...args),
  lstat:async(...args)=>lstatSync(...args),
  mkdir:async(...args)=>mkdirSync(...args),
  mkdtemp:async(...args)=>mkdtempSync(...args),
  readdir:async(...args)=>readdirSync(...args),
  readFile:async(...args)=>readFileSync(...args),
  readlink:async(...args)=>readlinkSync(...args),
  realpath:async(...args)=>realpathSync(...args),
  rename:async(...args)=>renameSync(...args),
  rm:async(...args)=>rmSync(...args),
  rmdir:async(...args)=>rmdirSync(...args),
  stat:async(...args)=>statSync(...args),
  symlink:async(...args)=>symlinkSync(...args),
  truncate:async(...args)=>truncateSync(...args),
  unlink:async(...args)=>unlinkSync(...args),
  writeFile:async(...args)=>writeFileSync(...args)
}
export const access=callbackAPI(accessSync)
export const appendFile=callbackAPI(appendFileSync)
export const chmod=callbackAPI(chmodSync)
export const copyFile=callbackAPI(copyFileSync)
export const link=callbackAPI(linkSync)
export const lstat=callbackAPI(lstatSync)
export const mkdir=callbackAPI(mkdirSync)
export const mkdtemp=callbackAPI(mkdtempSync)
export const readdir=callbackAPI(readdirSync)
export const readFile=callbackAPI(readFileSync)
export const readlink=callbackAPI(readlinkSync)
export const realpath=callbackAPI(realpathSync)
export const rename=callbackAPI(renameSync)
export const rm=callbackAPI(rmSync)
export const rmdir=callbackAPI(rmdirSync)
export const stat=callbackAPI(statSync)
export const symlink=callbackAPI(symlinkSync)
export const truncate=callbackAPI(truncateSync)
export const unlink=callbackAPI(unlinkSync)
export const writeFile=callbackAPI(writeFileSync)
realpath.native=realpath
export default {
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
