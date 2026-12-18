import {inspect,isDeepStrictEqual} from "node:util"
export class AssertionError extends Error {
  constructor({message,actual,expected,operator}){
    super(message||[inspect(actual),operator,inspect(expected)].join(" "))
    Object.assign(this,{name:"AssertionError",code:"ERR_ASSERTION",actual,expected,operator})
  }
}
function check(valid,actual,expected,operator,message){
  if(!valid)throw message instanceof Error?message:new AssertionError({actual,expected,operator,message})
}
export function ok(v,msg){check(v,v,true,"==",msg)}
export function fail(message){check(false,undefined,undefined,"fail",message||"Failed")}
export const strictEqual=(a,b,m)=>check(Object.is(a,b),a,b,"strictEqual",m)
export const notStrictEqual=(a,b,m)=>check(!Object.is(a,b),a,b,"notStrictEqual",m)
export const equal=(a,b,m)=>check(a==b,a,b,"==",m),notEqual=(a,b,m)=>check(a!=b,a,b,"!=",m)
export const deepStrictEqual=(a,b,m)=>check(isDeepStrictEqual(a,b),a,b,"deepStrictEqual",m)
export const notDeepStrictEqual=(a,b,m)=>check(!isDeepStrictEqual(a,b),a,b,"notDeepStrictEqual",m)
export const deepEqual=deepStrictEqual,notDeepEqual=notDeepStrictEqual
export const match=(a,b,m)=>check(b.test(a),a,b,"match",m),doesNotMatch=(a,b,m)=>check(!b.test(a),a,b,"doesNotMatch",m)
function verify(e,expected,message){
  if(!expected||typeof expected==="string")return
  const good=expected instanceof RegExp?expected.test(String(e)):
    typeof expected==="function"?(expected.prototype instanceof Error||expected===Error?e instanceof expected:expected(e)):
    Object.keys(expected).every(k=>isDeepStrictEqual(e[k],expected[k]))
  check(good,e,expected,"throws",message)
}
export function throws(fn,expected,msg){try{fn()}catch(e){return verify(e,expected,msg)}fail(msg||"Missing expected exception")}
export async function rejects(fn,expected,msg){
  try{await (typeof fn==="function"?fn():fn)}catch(e){return verify(e,expected,msg)}
  fail(msg||"Missing expected rejection")
}
export function doesNotThrow(fn){fn()}
export async function doesNotReject(fn){await(typeof fn==="function"?fn():fn)}
export function ifError(e){if(e!=null)throw e}
const api={AssertionError,fail,ok,strictEqual,notStrictEqual,deepStrictEqual,notDeepStrictEqual,throws,rejects,doesNotThrow,doesNotReject,ifError,match,doesNotMatch}
export const strict=Object.assign((v,m)=>ok(v,m),api,{equal:strictEqual,notEqual:notStrictEqual,deepEqual,notDeepEqual})
strict.strict=strict
export default Object.assign(ok,api,{equal,notEqual,deepEqual,notDeepEqual,strict})
