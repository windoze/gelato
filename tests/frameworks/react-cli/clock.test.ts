import { setTimeout as schedule } from "node:timers"
import { expect, test, vi } from "vitest"

test("fake Node timers", () => {
  vi.useFakeTimers({ fakeNodeBuiltins: true })
  try {
    const callback = vi.fn()
    schedule(callback, 100)
    vi.advanceTimersByTime(110)
    expect(callback).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
