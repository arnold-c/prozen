import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://prozen-docs.callumarnold.com",
  output: "static",
  build: {
    format: "directory",
  },
});
