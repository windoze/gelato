export const isArrayBuffer=x=>x instanceof ArrayBuffer, isArrayBufferView=ArrayBuffer.isView
export const isAnyArrayBuffer=x=>isArrayBuffer(x)||x instanceof SharedArrayBuffer
export const isTypedArray=x=>ArrayBuffer.isView(x)&&!(x instanceof DataView)
export const isUint8Array=x=>x instanceof Uint8Array, isDataView=x=>x instanceof DataView
export const isPromise=x=>x instanceof Promise, isNativeError=x=>x instanceof Error
export const isRegExp=x=>x instanceof RegExp, isDate=x=>x instanceof Date
export const isMap=x=>x instanceof Map, isSet=x=>x instanceof Set
export const isAsyncFunction=x=>Object.prototype.toString.call(x)==="[object AsyncFunction]"
export default {isArrayBuffer,isArrayBufferView,isAnyArrayBuffer,isTypedArray,isUint8Array,isDataView,isPromise,isNativeError,isRegExp,isDate,isMap,isSet,isAsyncFunction}
