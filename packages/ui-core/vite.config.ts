import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import dts from "vite-plugin-dts";
import { resolve } from "path";

export default defineConfig({
  plugins: [
    react(),
    dts({ rollupTypes: true, copyDtsFiles: true, exclude: ["**/*.test.*", "**/*.spec.*", "**/*.stories.*", "**/test/**"] }),
  ],
  build: {
    lib: {
      entry: resolve(__dirname, "src/index.ts"),
      formats: ["es"],
      fileName: "index",
    },
    rollupOptions: {
      external: [
        "react",
        "react-dom",
        "react/jsx-runtime",
        /^@patternfly\//,
        "react-markdown",
        "rehype-sanitize",
        "remark-gfm",
      ],
    },
  },
});
