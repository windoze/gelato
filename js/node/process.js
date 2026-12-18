import {host,system} from "gelato:node-internal"
import {Buffer} from "node:buffer"
import {EventEmitter} from "node:events"
import {Readable} from "node:stream"
import "node:timers"

export const {env,pid,ppid,arch,execPath}=system
env.NODE_ENV??="production"
export const platform=globalThis.__gelatoPlatform
export const argv=[execPath,globalThis.__gelatoFilename(globalThis.__gelatoEntry),...Gelato.args,...(system.worker?.argv??[])]
const loadNative=globalThis.__gelatoNativeLoad
delete globalThis.__gelatoNativeLoad
export function dlopen(mod,filename){
  if(!mod || typeof mod!=="object") throw new TypeError("Expected a module")
  if(typeof filename!=="string") throw new TypeError("Expected an addon filename")
  if (!loadNative) throw new Error("Native addons unavailable on this platform")
  mod.exports=loadNative(filename,mod.exports??{})
}
export const argv0=execPath, execArgv=[], versions={gelato:Gelato.version,node:"22.14.0",...loadNative?{napi:"10"}:{}}, version="v"+versions.node
export const cwd=()=>host("cwd")
export const chdir=dir=>{host("chdir",String(dir))}
export const nextTick=(fn,...args)=>queueMicrotask(()=>fn(...args))
export function hrtime(previous){
  const ns=hrtime.bigint()-(previous?BigInt(previous[0])*1000000000n+BigInt(previous[1]):0n)
  return [Number(ns/1000000000n),Number(ns%1000000000n)]
}
hrtime.bigint=()=>BigInt(host("time"))
export const uptime=()=>Number(hrtime.bigint())/1e9
function output(name,fd){
  return Object.assign(new EventEmitter(),{fd,isTTY:system.tty[fd]||undefined,write(chunk,enc,callback){
    if(typeof enc==="function"){callback=enc;enc=undefined}
    host(name,Buffer.from(chunk,enc).toString("base64"))
    if(callback)nextTick(callback)
    return true
  }})
}
export const stdin=Object.assign(new Readable({
  read(){
    const chunk=host("stdin")
    if(chunk===null){
      setTimeout(()=>{this._reading=false;this._schedule()},8)
      return
    }
    this.push(chunk==="" ? null : Buffer.from(chunk,"base64"))
  }
}),{fd:0,isTTY:system.tty[0]||undefined})
export const stdout=output("stdout",1),stderr=output("stderr",2)
const proc=new EventEmitter()
export function exit(code=proc.exitCode??0){proc.emit("exit",Number(code));if(system.worker)globalThis.__gelatoExitWorker(Number(code));else host("exit",Number(code))}
export const emitWarning=message=>console.warn(String(message))
Object.assign(proc,{pid,ppid,env,platform,arch,execPath,argv,argv0,execArgv,cwd,chdir,nextTick,
  dlopen,versions,version,uptime,hrtime,stdin,stdout,stderr,exit,emitWarning,release:{name:"gelato"}})
if(system.uid!=null){proc.getuid=()=>system.uid;proc.getgid=()=>system.gid}
globalThis.process=proc
export default proc
