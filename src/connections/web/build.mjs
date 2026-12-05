// Bundles the connections page into one self-contained index.html that the connections server serves.
import { build } from "esbuild";
import { writeFile } from "node:fs/promises";

{
  const result = await build({
    entryPoints: ["ConnectionsPage.tsx"],
    bundle: true,
    write: false,
    minify: true,
    loader: { ".png": "dataurl" },
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const script = result.outputFiles[0].text.replaceAll(
    /<\/script/gi,
    "<\\/script",
  );
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Bank Import</title></head><body><div id="root"></div><script>${script}</script></body></html>`;
  await writeFile("index.html", html);
}
