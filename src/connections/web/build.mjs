// Bundles the connections page into one self-contained index.html that the connections server serves.
// The script and the Tailwind CSS are both inlined: the page's CSP allows only this script (by hash)
// and inline styles. `node build.mjs --preview` also writes preview.html, a fixture page for review.
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

async function css() {
  const { stdout } = await run(
    "npx",
    ["@tailwindcss/cli", "-i", "globals.css", "--minify"],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  return stdout.replaceAll(/<\/style/gi, "<\\/style");
}

async function page(entry, file, title) {
  const result = await build({
    entryPoints: [entry],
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
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${title}</title><style>${styles}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
  await writeFile(file, html);
}

const styles = await css();
await page("ConnectionsPage.tsx", "index.html", "Bank Import");
if (process.argv.includes("--preview")) {
  await page("preview/Preview.tsx", "preview.html", "Bank Import preview");
}
