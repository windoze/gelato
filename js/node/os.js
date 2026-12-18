import {system} from "gelato:node-internal"
import process from "node:process"
export const platform=()=>process.platform, arch=()=>process.arch, tmpdir=()=>system.tmp, homedir=()=>system.home
export const hostname=()=>system.hostname, release=()=>system.release, endianness=()=>system.endianness
export const machine=()=>system.machine,type=()=>system.type,version=()=>system.version
export const availableParallelism=()=>system.cpus
export const EOL=platform()==="win32"?"\r\n":"\n",devNull=platform()==="win32"?"\\\\.\\nul":"/dev/null"
export const userInfo=()=>({uid:system.uid,gid:system.gid,homedir:system.home,username:process.env.USER||process.env.USERNAME,shell:process.env.SHELL})
export const cpus=()=>Array.from({length:system.cpus},()=>({model:system.machine,speed:0,times:{user:0,nice:0,sys:0,idle:0,irq:0}}))
export const totalmem=()=>system.totalmem
export default {totalmem,cpus,platform,arch,tmpdir,homedir,hostname,release,endianness,machine,type,version,availableParallelism,EOL,devNull,userInfo}
