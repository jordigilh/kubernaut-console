import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import dts from "vite-plugin-dts";
import ts from "typescript";
import { resolve } from "path";

export default defineConfig({
  plugins: [
    react(),
    dts({
      rollupTypes: true,
      copyDtsFiles: true,
      exclude: ["**/*.test.*", "**/*.spec.*", "**/*.stories.*", "**/test/**"],
      // #342: strict-mode source debt must regress loudly, not as a
      // non-fatal log line. The dts program's Error-category diagnostics
      // (declaration, semantic and syntactic — dependency diagnostics are
      // suppressed by the plugin's hard-coded skipLibCheck) fail the build.
      afterDiagnostic: (diagnostics) => {
        const errors = diagnostics.filter((diagnostic) => diagnostic.category === 1 /* ts.DiagnosticCategory.Error */);
        if (errors.length > 0) {
          const details = errors
            .map((diagnostic) => {
              const file = diagnostic.file ? `${diagnostic.file.fileName}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}` : "(no file)";
              const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
              return `${file} ${diagnostic.code}: ${message}`;
            })
            .join("\n");
          throw new Error(`[dts] ${errors.length} TypeScript diagnostic error(s) — failing the build (#342 strict-mode gate):\n${details}`);
        }
      },
    }),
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
        "react-markdown",
        "rehype-sanitize",
        "remark-gfm",
      ],
    },
  },
});
