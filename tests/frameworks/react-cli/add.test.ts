import { test, expect, vi } from "vitest"
declare const __DESSERT__: string

test("Vite defines", () => expect(__DESSERT__).toBe("gelato"))

test("addition", async () => {
  expect(process.env.NODE_ENV).toBe("test")
  const increment = vi.fn((x: number) => x + 2)
  const answer = await Promise.resolve(increment(40))
  expect(increment).toHaveBeenCalledWith(40)
  expect(answer).toBe(42)
})
