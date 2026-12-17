// 在 Gelato 内验证 Web Streams 的状态转换和与 Fetch 正文的衔接。
function check(value, message) {
  if (!value) throw new Error(message)
}

async function rejects(promise, reason) {
  try {
    await promise
  } catch (error) {
    check(error === reason, "lost rejection reason")
    return
  }
  throw new Error("expected rejection")
}

{
  let value = 0
  const bytes = new ReadableStream({
    type: "bytes",
    pull(controller) {
      check(controller instanceof ReadableByteStreamController, "byte controller")
      const request = controller.byobRequest
      check(request instanceof ReadableStreamBYOBRequest, "BYOB request")
      request.view[0] = ++value
      request.respond(1)
      if (value === 3) controller.close()
    }
  })
  const reader = bytes.getReader({ mode: "byob" })
  check(reader instanceof ReadableStreamBYOBReader && bytes.locked, "BYOB reader")
  const chunk = await reader.read(new Uint8Array(5), { min: 3 })
  check(String(chunk.value) === "1,2,3", "BYOB minimum")
  check((await reader.read(new Uint8Array(1))).done, "BYOB EOF")
  await reader.closed
  reader.releaseLock()
  check(!bytes.locked, "unlock byte source")
}

{
  const input = new ReadableStream({
    type: "bytes",
    pull(c) {
      c.enqueue(Uint8Array.of(7, 8))
      const request = c.byobRequest
      c.close()
      request.respond(0)
    }
  })
  const reader = input.getReader({mode: "byob"})
  const last = await reader.read(new Uint8Array(6), {min: 4})
  check(last.done && String(last.value) === "7,8", "short final BYOB read")
  const auto = new ReadableStream({
    type: "bytes",
    autoAllocateChunkSize: 4,
    pull(c) {
      const request = c.byobRequest
      request.view[0] = 42
      request.respondWithNewView(request.view.subarray(0, 1))
      c.close()
    }
  })
  check(String(await new Response(auto).bytes()) === "42", "auto allocation")
}

{
  const res = new Response("gelato")
  const bytes = res.body.getReader({mode: "byob"})
  check(!res.bodyUsed, "locking alone does not consume")
  bytes.releaseLock()
  const clone = res.clone()
  const reader = clone.body.getReader({mode: "byob"})
  const first = await reader.read(new Uint8Array(3))
  check(new TextDecoder().decode(first.value) === "gel", "byte tee")
  check(clone.bodyUsed && !res.bodyUsed, "independent branches")
  await Promise.all([reader.cancel(), res.text().then(v => check(v === "gelato", "original"))])
  check(res.bodyUsed, "disturbed after draining")
}

{
  const count = new CountQueuingStrategy({highWaterMark: 2})
  const size = new ByteLengthQueuingStrategy({highWaterMark: 3})
  check(count.size("abc") === 1 && size.size(new Uint8Array(3)) === 3, "queue sizes")
  let resume, flushed = false
  const blocked = new Promise(done => { resume = done })
  const sink = new WritableStream({
    start(c) { check(c instanceof WritableStreamDefaultController, "writable controller") },
    write() { return blocked },
    close() { flushed = true }
  }, size)
  const writer = sink.getWriter()
  check(writer instanceof WritableStreamDefaultWriter && sink.locked, "writer lock")
  const write = writer.write(new Uint8Array(4))
  let ready = false
  const waiting = writer.ready.then(() => { ready = true })
  await Promise.resolve()
  check(writer.desiredSize === -1 && !ready, "backpressure")
  resume()
  await Promise.all([waiting, write])
  check(writer.desiredSize === 3 && ready, "drain")
  await writer.close()
  await writer.closed
  writer.releaseLock()
  check(!sink.locked && flushed, "sink completion")
}

{
  const seen = []
  const source = ReadableStream.from([1, 2, 3])
  const transform = new TransformStream({
    transform(n, c) {
      check(c instanceof TransformStreamDefaultController, "transform controller")
      c.enqueue(2 * n)
    },
    flush(c) { c.enqueue("end") }
  })
  const sink = new WritableStream({ write(n) { seen.push(n) } })
  await source.pipeThrough(transform).pipeTo(sink)
  check(String(seen) === "2,4,6,end" && !source.locked && !sink.locked, "transform pipeline")
  const iter = ReadableStream.from([1, 2])
  for await (const x of iter.values({ preventCancel: true })) {
    check(x === 1, "async iteration")
    break
  }
  const reader = iter.getReader()
  check(reader instanceof ReadableStreamDefaultReader && (await reader.read()).value === 2,
    "preventCancel")
  await reader.cancel()
  reader.releaseLock()
}

{
  let cancelled, aborted, signal
  const src = new ReadableStream({
    start(c) { check(c instanceof ReadableStreamDefaultController, "default controller") },
    cancel(reason) { cancelled = reason }
  })
  const dst = new WritableStream({
    start(c) { signal = c.signal },
    abort(reason) { aborted = reason }
  })
  const controller = new AbortController()
  const reason = new Error("cancel pipeline")
  const done = src.pipeTo(dst, { signal: AbortSignal.any([controller.signal]) })
  controller.abort(reason)
  await rejects(done, reason)
  check(signal.aborted && signal.reason === reason && aborted === reason && cancelled === reason,
    "abort propagation")
  check(!src.locked && !dst.locked, "unlock after abort")
  const broken = new TransformStream({ transform() { throw reason } })
  await rejects(ReadableStream.from([1]).pipeThrough(broken).pipeTo(new WritableStream()), reason)
}

{
  const output = []
  await ReadableStream.from(["a\ud83c", "\udf68好"])
    .pipeThrough(new TextEncoderStream())
    .pipeThrough(new TransformStream({
      transform(chunk, c) { for (const byte of chunk) c.enqueue(Uint8Array.of(byte)) }
    }))
    .pipeThrough(new TextDecoderStream())
    .pipeTo(new WritableStream({ write(value) { output.push(value) } }))
  check(output.join("") === "a🍨好", "split code points")
}
console.log("streams ok")
