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
export default {spawnSync,execFileSync,execSync}
