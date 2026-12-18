import React from "react"
import { fireEvent, render, cleanup, waitFor } from "@testing-library/react"
import { expect, test, afterEach } from "vitest"
import App from "./App"

afterEach(cleanup)

function Menu() {
  const [label, setLabel] = React.useState("Loading")
  React.useEffect(() => {
    const id = setTimeout(() => setLabel("Pistachio"), 10)
    return () => clearTimeout(id)
  }, [])
  return <p role="status">{label}</p>
}

test("click changes the counter", async () => {
  const view = render(<App />)
  const button = view.getByRole("button", { name: "Scoops 0" })
  fireEvent.click(button)
  await waitFor(() => expect(button.textContent).toBe("Scoops 1"))
  expect(view.getByRole("button", { name: "Scoops 1" })).toBe(button)
})

test("cleanup and asynchronous updates", async () => {
  expect(document.querySelector("button")).toBeNull()
  const view = render(<Menu />)
  expect(view.getByRole("status").textContent).toBe("Loading")
  expect(await view.findByText("Pistachio")).toBe(view.getByRole("status"))
  view.unmount()
  expect(view.queryByRole("status")).toBeNull()
})
