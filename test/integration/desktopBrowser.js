"use strict";

const path = require("node:path");

// Opt in with UFOO_TEST_DESKTOP_BROWSER=webkit or chrome. Both use disposable
// contexts. Chrome also supports pointer tests on a locked macOS desktop.
const desktopBrowser = process.env.UFOO_TEST_DESKTOP_BROWSER;

function launchDesktopBrowser() {
  const { chromium, webkit } = require("playwright");
  if (desktopBrowser === "chrome") return chromium.launch({ channel: "chrome", headless: true });
  if (desktopBrowser && desktopBrowser !== "webkit") throw new Error("Expected webkit or chrome");
  return webkit.launch({ executablePath: process.env.UFOO_TEST_WEBKIT_EXECUTABLE || undefined });
}

async function withDesktop(contents, run, pageOptions = {}) {
  const src = path.resolve(__dirname, "../../apps/desktop/src");
  const esbuild = require(require.resolve("esbuild", { paths: [src] }));
  const { outputFiles } = await esbuild.build({
    bundle: true, write: false, jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '"https://desktop.invalid/desktop.js"' },
    stdin: { resolveDir: src, loader: "tsx", contents },
    plugins: [{ name: "isolated-preview", setup(build) {
      build.onResolve({ filter: /\/ufooClient$/ }, args => ({ path: args.path, namespace: "fixture" }));
      build.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: `
          export const ufooBridge = {
            sendCommand: (...args) => window.command(...args),
            getTransportSnapshot: () => ({ mode: "tauri" }),
            subscribe(fn) { window.emit = (name, payload) => fn({ kind: "event", name, payload }); return () => {}; },
            subscribeTransport: () => () => {},
            init() { window.emit("app.snapshot", { scope: "project", active_root: "/fixture", entries: [] }); },
          };
        `,
      }));
    } }],
  });
  const browser = await launchDesktopBrowser();
  try {
    const page = await browser.newPage(pageOptions);
    page.setDefaultTimeout(3000);
    await run(page, () => page.addScriptTag({ content: outputFiles[0].text }));
  } finally {
    await browser.close();
  }
}

module.exports = { desktopBrowser, launchDesktopBrowser, withDesktop };
