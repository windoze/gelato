// 独立客户端验证同一 session 的并发、ALPN 和握手时实际收到的证书。
import assert from "node:assert/strict"
import { X509Certificate } from "node:crypto"
import { once } from "node:events"
import { readFileSync, writeFileSync } from "node:fs"
import { connect } from "node:http2"

const [url, certFile, keyFile, otherCert, otherKey] = process.argv.slice(2)
const protocol = new URL(url).protocol

async function open(ca) {
  const client = connect(url, ca ? { ca, servername: "localhost" } : {})
  await once(client, "connect")
  assert.equal(client.alpnProtocol, ca ? "h2" : "h2c")
  if (ca) {
    assert.equal(client.socket.getPeerCertificate().fingerprint256, new X509Certificate(ca).fingerprint256)
  }
  return client
}

async function request(client, path, body, status = 200) {
  const stream = client.request({
    ":method": body ? "POST" : "GET", ":path": path, ":authority": "example.test"
  })
  const response = once(stream, "response")
  if (body) stream.write(body)
  stream.end()
  const [headers] = await response
  assert.equal(headers[":status"], status)
  const chunks = []
  for await (const data of stream) chunks.push(data)
  return Buffer.concat(chunks).toString()
}

async function verifyCertificate(ca) {
  const client = await open(ca)
  try {
    assert.equal(JSON.parse(await request(client, "/"))[0], "2.0")
  } finally {
    client.close()
  }
}

const original = certFile && readFileSync(certFile)
const session = await open(original)
try {
  // 第一个流等第二个流，第二个流又要等第一个流启动。串行处理会超时。
  const [first, second, stream] = await Promise.all([
    request(session, "/wait"), request(session, "/release?x=y", "test"), request(session, "/stream")
  ])
  assert.deepEqual(JSON.parse(first), ["2.0", "GET", protocol + "//example.test/wait", ""])
  assert.deepEqual(JSON.parse(second), ["2.0", "POST", protocol + "//example.test/release?x=y", "test"])
  assert.equal(stream, "abcd")
  if (original) {
    const originalKey = readFileSync(keyFile)
    const other = readFileSync(otherCert)
    const replacementKey = readFileSync(otherKey)
    writeFileSync(certFile, other)
    await verifyCertificate(original)
    await request(session, "/reload", undefined, 409)
    await verifyCertificate(original)
    writeFileSync(keyFile, replacementKey)
    await verifyCertificate(other)
    // 仍通过最初的会话切换到另一对文件。这次禁用自动更新。
    writeFileSync(otherCert, original)
    writeFileSync(otherKey, originalKey)
    await request(session, "/manual")
    await verifyCertificate(original)
    writeFileSync(otherCert, other)
    writeFileSync(otherKey, replacementKey)
    await verifyCertificate(original)
    await request(session, "/reload")
    await verifyCertificate(other)
    assert.equal(session.socket.getPeerCertificate().fingerprint256,
      new X509Certificate(original).fingerprint256)
  } else {
    await request(session, "/reload", undefined, 409)
  }
  await request(session, "/stop")
} finally {
  session.close()
}
