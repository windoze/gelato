const legacy = require("./legacy")
const edge = require("./edge")
exports.version = edge.version
exports.renderToString = legacy.renderToString
exports.renderToStaticMarkup = legacy.renderToStaticMarkup
exports.renderToReadableStream = edge.renderToReadableStream
exports.resume = edge.resume
