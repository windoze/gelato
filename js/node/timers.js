export const {setTimeout,clearTimeout}=globalThis
export const setImmediate=(fn,...args)=>setTimeout(fn,0,...args)
export const clearImmediate=clearTimeout
export function setInterval(fn,delay,...args){
  const timer={active:true}
  function tick(){
    if(!timer.active)return
    fn(...args)
    if(timer.active)timer.id=setTimeout(tick,delay)
  }
  timer.id=setTimeout(tick,delay)
  return timer
}
export function clearInterval(timer){if(timer){timer.active=false;clearTimeout(timer.id)}}
Object.assign(globalThis,{setImmediate,clearImmediate,setInterval,clearInterval})
export default {setTimeout,clearTimeout,setImmediate,clearImmediate,setInterval,clearInterval}
