import {system} from "gelato:node-internal"
export const isatty=fd=>!!system.tty[fd]
export default {isatty}
