import {setupIPC} from "gelato:ipc"
import {fileURLToPath} from "node:url"
import {host} from "gelato:node-internal"
import {Buffer} from "node:buffer"
export function spawnSync(command,args=[],opts={}){
  if(!Array.isArray(args)){opts=args;args=[]}
  if(opts.shell){
    const shell=typeof opts.shell==="string"?opts.shell:process.platform==="win32"?"cmd.exe":"/bin/sh"
    args=[process.platform==="win32"?"/c":"-c",[command,...args].join(" ")]
    command=shell
  }
  const options={env:opts.env??process.env,cwd:opts.cwd,stdio:opts.stdio}
  if(opts.input!=null)options.input=Buffer.from(opts.input).toString("base64")
  let result
  try{result=host("spawn",command,args.map(String),options)}
  catch(error){return {error,status:null,pid:0,output:null,signal:null}}
  const decode=s=>{
    if(["inherit","ignore"].includes(opts.stdio))return null
    const b=Buffer.from(s,"base64")
    return opts.encoding&&opts.encoding!=="buffer"?b.toString(opts.encoding):b
  }
  const stdout=decode(result.stdout),stderr=decode(result.stderr)
  return {...result,stdout,stderr,output:[null,stdout,stderr],signal:null}
}
export function execFileSync(file,args,options){
  const result=spawnSync(file,args,options)
  if(result.error)throw result.error
  if(result.status!==0)throw Object.assign(new Error("Command failed: "+file+"\n"+(result.stderr||"")),result)
  return result.stdout
}
export const execSync=(command,options={})=>execFileSync(command,[],{...options,shell:options.shell||true})

import {subscribe,control,ref,jobError} from "gelato:node-internal"
import {EventEmitter} from "node:events"
import {Readable,Writable} from "node:stream"
const signals={SIGHUP:1,SIGINT:2,SIGQUIT:3,SIGABRT:6,SIGKILL:9,SIGTERM:15}
export class ChildProcess extends EventEmitter {
  exitCode=null
  signalCode=null
  killed=false
  constructor(command,args,opts){
    super()
    this.spawnfile=command
    this.spawnargs=[command,...args]
    const piped=i=>!["ignore","inherit"].includes(Array.isArray(opts.stdio)?opts.stdio[i]:opts.stdio)
    this.stdout=piped(1)?new Readable():null
    this.stderr=piped(2)?new Readable():null
    this.stdin=piped(0)?new Writable({
      write:(data,enc,cb)=>{
        this._written=cb
        if(!control(this._id,"write",Buffer.from(data).toString("base64")))cb(new Error("Child closed stdin"))
      },
      final:cb=>{control(this._id,"end");cb()}
    }):null
    this.stdio=[this.stdin,this.stdout,this.stderr]
    try{
      const [id,[pid,ipc]]=host("submit","spawn",{ipc:opts.ipc,command,args:args.map(String),cwd:opts.cwd,env:opts.env??process.env,stdio:opts.stdio})
      this.pid=pid
      if(ipc!=null)setupIPC(this,ipc,opts.ipc)
      this._id=subscribe(id,(kind,data)=>{
        switch(kind){
          case "stdout":case "stderr":this[kind]?.push(data===null?null:Buffer.from(data,"base64"));break
          case "written":this._written?.();break
          case "error":this.emit("error",jobError(data,"spawn",command));break
          case "exit":
            this.exitCode=data[0]
            this.signalCode=Object.keys(signals).find(name=>signals[name]===data[1])??null
            this.emit("exit",this.exitCode,this.signalCode)
            break
          case "close":
            clearTimeout(this._timer)
            opts.signal?.removeEventListener("abort",cancel)
            // IPC and stdio are drained by different tasks. Deliver all messages before close.
            if (this.channel) this.once("disconnect",()=>queueMicrotask(()=>this.emit("close",this.exitCode,this.signalCode)))
            else queueMicrotask(()=>this.emit("close",this.exitCode,this.signalCode))
            break
        }
      })
      const cancel=()=>{
        this.kill(opts.killSignal)
        this.emit("error",Object.assign(new Error("Operation aborted"),{name:"AbortError",code:"ABORT_ERR"}))
      }
      queueMicrotask(()=>this.emit("spawn"))
      if(opts.signal?.aborted)queueMicrotask(cancel)
      else opts.signal?.addEventListener("abort",cancel,{once:true})
      if(opts.timeout>0)this._timer=setTimeout(()=>this.kill(opts.killSignal),opts.timeout)
    }catch(e){queueMicrotask(()=>{
      this.exitCode=e.errno??-1
      this.emit("error",e)
      this.stdin?.destroy()
      this.stdout?.push(null)
      this.stderr?.push(null)
      queueMicrotask(()=>this.emit("close",this.exitCode,null))
    })}
  }
  kill(signal="SIGTERM"){
    const number=typeof signal==="number"?signal:signals[signal]
    if(number==null)throw new TypeError("Unknown signal: "+signal)
    if(this.exitCode!=null||this.signalCode||!this.pid)return false
    return this.killed=control(this._id,"kill",number)
  }
  ref(){ref(this._id);return this}
  unref(){ref(this._id,false);return this}
}
export function fork(modulePath,args=[],options={}){
  if(!Array.isArray(args)){options=args??{};args=[]}
  const stdio=options.stdio??(options.silent?"pipe":"inherit")
  const ipc=options.serialization??"json"
  const file=modulePath instanceof URL?fileURLToPath(modulePath):modulePath
  if(typeof file!=="string"||!file)throw new TypeError("Expected a module path")
  const env={...(options.env??process.env),GELATO_EXEC_ARGV:JSON.stringify(options.execArgv??process.execArgv)}
  return new ChildProcess(options.execPath??process.execPath,[file,...args],{...options,stdio,ipc,env})
}
export function spawn(command,args=[],opts={}){
  if(!Array.isArray(args)){opts=args??{};args=[]}
  if(opts.shell){
    const shell=typeof opts.shell==="string"?opts.shell:process.platform==="win32"?"cmd.exe":"/bin/sh"
    args=[process.platform==="win32"?"/c":"-c",[command,...args].join(" ")]
    command=shell
  }
  return new ChildProcess(command,args,opts)
}
export function execFile(file,args=[],opts={},callback){
  if(!Array.isArray(args)){callback=opts;opts=args;args=[]}
  if(typeof opts==="function"){callback=opts;opts={}}
  if(typeof callback!=="function")callback=()=>{}
  const child=spawn(file,args,opts)
  const chunks={stdout:[],stderr:[]}
  let error
  for (const key of ["stdout","stderr"]){
    let size=0
    child[key]?.on("data",chunk=>{
      size+=chunk.length
      if(size>(opts.maxBuffer??1048576)){
        error??=Object.assign(new RangeError(key+" exceeded maxBuffer"),{code:"ERR_CHILD_PROCESS_STDIO_MAXBUFFER"})
        child.kill(opts.killSignal)
      }else chunks[key].push(chunk)
    })
  }
  child.on("error",err=>{error=err})
  child.on("close",(code,signal)=>{
    const decode=list=>opts.encoding==="buffer"||opts.encoding===null?Buffer.concat(list):Buffer.concat(list).toString(opts.encoding||"utf8")
    const stdout=decode(chunks.stdout),stderr=decode(chunks.stderr)
    if(code!==0)error??=Object.assign(new Error("Command failed: "+file+"\n"+stderr),{code,signal,killed:child.killed})
    callback(error||null,stdout,stderr)
  })
  return child
}
export function exec(command,opts={},cb){
  if(typeof opts==="function"){cb=opts;opts={}}
  return execFile(command,[],{...opts,shell:opts.shell||true},cb)
}
for(const fn of [exec,execFile]){
  fn[Symbol.for("nodejs.util.promisify.custom")]=(...args)=>{
    let child
    const promise=new Promise((resolve,reject)=>{
      child=fn(...args,(err,stdout,stderr)=>err?reject(Object.assign(err,{stdout,stderr})):resolve({stdout,stderr}))
    })
    promise.child=child
    return promise
  }
}
export default {ChildProcess,fork,spawn,exec,execFile,spawnSync,execFileSync,execSync}
