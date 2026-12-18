export const escape=encodeURIComponent
export function unescape(s){try{return decodeURIComponent(s)}catch{return s}}
export function parse(text,sep="&",eq="=",opts={}){
  const out=Object.create(null)
  if(typeof text!=="string"||!text)return out
  const decode=s=>(opts.decodeURIComponent||unescape)(s.replace(/\+/g," "))
  for(const pair of text.split(sep,opts.maxKeys===0?undefined:opts.maxKeys??1000)){
    if(!pair)continue
    const i=pair.indexOf(eq),key=decode(i<0?pair:pair.slice(0,i)),value=decode(i<0?"":pair.slice(i+eq.length))
    out[key]=key in out?[].concat(out[key],value):value
  }
  return out
}
export function stringify(obj,sep="&",eq="=",opts={}){
  const enc=opts.encodeURIComponent||escape
  return Object.entries(obj||{}).flatMap(([k,v])=>[].concat(v).map(value=>enc(k)+eq+enc(value??""))).join(sep)
}
export {parse as decode,stringify as encode}
export default {parse,stringify,decode:parse,encode:stringify,escape,unescape}
