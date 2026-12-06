import { defineAppConfig } from "likec4/config";

// Read by `likec4 serve` and `likec4 build`. Hash history and a relative base let the static
// site run from any path, and keep the relative brand asset URLs resolving from the root.
export default defineAppConfig({
  title: "splitch architecture",
  base: "./",
  useHashHistory: true,
  publicDir: "./public",
  customization: "./src/site/customization.tsx",
  build: { outDir: "./dist", webcomponent: false },
});
