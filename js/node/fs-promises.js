import { promises } from "node:fs"
export default promises
export const {constants,open,access,appendFile,chmod,copyFile,link,lstat,mkdir,mkdtemp,readdir,readFile,readlink,realpath,rename,rm,rmdir,stat,symlink,truncate,unlink,writeFile}=promises
