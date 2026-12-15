import esbuild from "esbuild";
import builtins from "builtin-modules";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const watch = process.argv[2] === "watch";

const outdir = "dist";
mkdirSync(outdir, { recursive: true });

const copyAssets = {
  name: "copy-assets",
  setup(build) {
    build.onEnd(() => {
      for (const f of ["manifest.json", "styles.css"]) copyFileSync(f, join(outdir, f));
    });
  },
};

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  target: "es2020",
  platform: "browser",
  outfile: join(outdir, "main.js"),
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtins],
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  logLevel: "info",
  plugins: [copyAssets],
});

if (watch) await ctx.watch();
else {
  await ctx.rebuild();
  await ctx.dispose();
}
