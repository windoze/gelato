import {inheritIPC} from "gelato:ipc"
import {host,system} from "gelato:node-internal"
import {Buffer} from "node:buffer"
import {EventEmitter} from "node:events"
import {Readable} from "node:stream"
import "node:timers"

export const {env,pid,ppid,arch,execPath}=system
if(system.worker?.env) {
  for(const key of Object.keys(env))delete env[key]
  Object.assign(env,system.worker.env)
}
// Package tools select development, test or production themselves when unset.
if (!env.npm_node_execpath) env.NODE_ENV??="production"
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
export const argv0=execPath, execArgv=system.worker?.execArgv??(env.GELATO_IPC_FD ? JSON.parse(env.GELATO_EXEC_ARGV??"[]") : []), versions={gelato:Gelato.version,node:"22.14.0",...loadNative?{napi:"10"}:{}}, version="v"+versions.node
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
    const op=system.worker?.[name]?(fd===1?"workerStdout":"workerStderr"):name
    host(op,Buffer.from(chunk,enc).toString("base64"))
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
if (stdin.isTTY && platform!=="win32" && !system.worker) {
  stdin.isRaw=false
  stdin.setRawMode=value=>{
    host("rawMode",!!value)
    stdin.isRaw=!!value
    return stdin
  }
}
for(const out of [stdout,stderr]) if(out.isTTY){
  out.getWindowSize=()=>platform==="win32"?[80,24]:host("window",out.fd)
  Object.defineProperties(out,{
    columns:{get:()=>out.getWindowSize()[0]},
    rows:{get:()=>out.getWindowSize()[1]}
  })
}
const nativeMemory = globalThis.__gelatoMemoryUsage
delete globalThis.__gelatoMemoryUsage
export function memoryUsage(){ return nativeMemory() }
memoryUsage.rss = () => memoryUsage().rss
const proc=new EventEmitter()
const signals=system.signals??{}
export function kill(pid,signal="SIGTERM"){
  if(!Number.isInteger(pid)||pid!==(pid|0))throw new TypeError("Invalid pid")
  const n=typeof signal==="string"?signals[signal.toUpperCase()]:signal
  if(!Number.isInteger(n)||n<0||n>127)throw new TypeError("Unknown signal: "+signal)
  return host("kill",pid,n)
}
if(!system.worker&&system.signals){
  const watched=new Set()
  let timer
  proc.on("newListener",name=>{
    if(!["SIGINT","SIGTERM","SIGHUP","SIGQUIT","SIGUSR1","SIGUSR2","SIGWINCH"].includes(name)||watched.has(name))return
    host("signal",signals[name],true)
    watched.add(name)
    timer??=setInterval(()=>{
      const pending=host("signals")
      for(const name of [...watched])if(pending&(1<<signals[name]))proc.emit(name,name,signals[name])
    },10).unref()
  })
  proc.on("removeListener",name=>{
    if(proc.listenerCount(name)||!watched.delete(name))return
    host("signal",signals[name],false)
    if(!watched.size){clearInterval(timer);timer=undefined}
  })
}
export function exit(code=proc.exitCode??0){
  proc.exitCode=Number(code)
  if(!proc._exiting){
    proc._exiting=true
    proc.emit("exit",proc.exitCode)
  }
  if(system.worker)globalThis.__gelatoExitWorker(proc.exitCode)
  else host("exit",proc.exitCode)
}
export const emitWarning=message=>console.warn(String(message))
Object.assign(proc,{pid,ppid,env,platform,arch,execPath,argv,argv0,execArgv,cwd,chdir,nextTick,
  dlopen,versions,version,uptime,hrtime,stdin,stdout,stderr,exit,kill,memoryUsage,emitWarning,release:{name:"gelato"}})
if(system.uid!=null){proc.getuid=()=>system.uid;proc.getgid=()=>system.gid}
globalThis.process=proc
if(env.GELATO_IPC_FD)delete env.GELATO_EXEC_ARGV
inheritIPC(proc)
export default proc
