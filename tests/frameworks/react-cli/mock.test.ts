import { expect, test, vi } from "vitest"
import { flavor } from "./flavor"

vi.mock("./flavor", () => ({ flavor: () => "pistachio" }))

test("mocked flavor", () => {
  expect(flavor()).toMatchInlineSnapshot('"pistachio"')
})
