import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

export default defineConfig({
  plugins: [react()],
  test: { environment: "happy-dom" },
  define: { __DESSERT__: JSON.stringify("gelato") },
  server: { host: "127.0.0.1", port: 0 },
  optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-dev-runtime"] }
})
