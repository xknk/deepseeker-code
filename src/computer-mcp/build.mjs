/** esbuild bundle（vsix 瘦身同款纪律：纯 JS、零 external、单文件产物）。 */
import { build } from "esbuild";
await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    platform: "node",
    target: "node18",
    format: "esm",
    outfile: "dist/index.mjs",
    minify: true,
    legalComments: "none",
});
console.log("built dist/index.mjs");
