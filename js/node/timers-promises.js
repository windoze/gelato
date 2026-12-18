export function setTimeout(delay=1,value,{signal,ref=true}={}){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(signal.reason)
    const id=globalThis.setTimeout(()=>{signal?.removeEventListener("abort",abort);resolve(value)},delay)
    if (!ref) id.unref()
    const abort=()=>{clearTimeout(id);reject(signal.reason)}
    signal?.addEventListener("abort",abort,{once:true})
  })
}
export const setImmediate=(value,options)=>setTimeout(0,value,options)
export async function* setInterval(delay,value,options){
  while(true) yield await setTimeout(delay,value,options)
}
export const scheduler={wait:(delay,opts)=>setTimeout(delay,undefined,opts),yield:()=>setImmediate()}
export default {setTimeout,setImmediate,setInterval,scheduler}
