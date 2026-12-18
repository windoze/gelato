import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { test, expect } from "vitest"
import App from "./App"

test("renders a React button", () => {
  expect(renderToStaticMarkup(<App />)).toBe("<button>Scoops 0</button>")
})
