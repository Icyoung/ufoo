"use strict";

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { desktopBrowser, launchDesktopBrowser } = require("./desktopBrowser");
const desktopTest = desktopBrowser || process.env.UFOO_TEST_WEBKIT_EXECUTABLE ? test : test.skip;

async function withDesktop(contents, run) {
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
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await run(page, () => page.addScriptTag({ content: outputFiles[0].text }));
  } finally {
    await browser.close();
  }
}

desktopTest("Markdown image markers stay out of file buttons while literal punctuation and code survive", async () => {
  await withDesktop(`
    import { createRoot } from "react-dom/client";
    import { MarkdownBlock } from "./components/MarkdownBlock";
    window.opened = [];
    createRoot(document.body).render(<MarkdownBlock text={window.message} onOpenFile={file => window.opened.push(file)} />);
  `, async (page, mount) => {
    await page.evaluate(message => { window.message = message; }, [
      "完成! ![预览](assets/image.png) 和 ![](assets/icon (2).svg)",
      "",
      "[说明](docs/guide.md) \\![原图](assets/a.jpg) ![远程](https://example.invalid/cover.png)",
      "",
      "`![代码](sample.png)`",
    ].join("\n"));
    await mount();
    const paragraphs = page.locator("p");
    await paragraphs.first().waitFor();
    expect(await paragraphs.allTextContents()).toEqual([
      "完成! 预览 和 icon (2).svg", "说明 !原图 远程", "![代码](sample.png)",
    ]);
    for (const name of ["预览", "icon (2).svg", "说明", "原图"]) await page.getByRole("button", { name, exact: true }).click();
    expect(await page.evaluate(() => window.opened)).toEqual(["assets/image.png", "assets/icon (2).svg", "docs/guide.md", "assets/a.jpg"]);
    expect(await page.getByRole("link", { name: "远程" }).getAttribute("href")).toBe("https://example.invalid/cover.png");
    expect(await page.locator("img").count()).toBe(0);
  });
}, 15000);

desktopTest("chat previews SVG once from the correct worktree, keeps the PNG tool preview and never fetches remote links", async () => {
  const { readWorkspacePreviewChunk } = require("../../src/ui/workspaceInspector");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-md-"));
  try {
    const worker = path.join(root, "worker");
    fs.mkdirSync(worker);
    const picture = path.join(worker, "hero (2).svg");
    fs.writeFileSync(picture, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50"><rect width="100" height="40"/></svg>');
    fs.copyFileSync(picture, path.join(worker, "badge.svg"));
    const png = path.join(worker, "poster.png");
    fs.copyFileSync(path.resolve(__dirname, "../../apps/desktop/public/icon-192.png"), png);
    const { revision, size } = readWorkspacePreviewChunk(root, { filePath: png, imageInfo: true });
    await withDesktop(`
      import { createRoot } from "react-dom/client";
      import { TranscriptStream } from "./components/TranscriptStream";
      import { setAppearance } from "./appearance";
      setAppearance({language:"en"});
      window.opened = [];
      const app = createRoot(document.body);
      window.show = props => app.render(<TranscriptStream {...props} defaultSpeaker="ucode" onOpenFile={path => window.opened.push(path)} />);
    `, async (page, mount) => {
      const requests = [], external = [];
      await page.route(/^https?:/, route => {
        const url = route.request().url();
        if (!url.startsWith("https://desktop.invalid/assets/")) external.push(url);
        return route.abort();
      });
      await page.exposeFunction("command", (name, input) => {
        requests.push({ name, ...input });
        return readWorkspacePreviewChunk(root, input);
      });
      await mount();
      const generated = { path: "poster.png", open_path: png, revision, width: 384, height: 384, bytes: size };
      await page.evaluate(({ worker, generated }) => window.show({ imageRoot: worker, entries: [
        { id: "first", kind: "user", text: "Show both versions" },
        { id: "generated", kind: "tool", tool_name: "generate_image", tool_status: "done", generated_image: generated },
        { id: "reply", kind: "assistant", text: [
          "![PNG](./poster.png)", "![Vector](<hero%20(2).svg> \"Title\")", "[Source](hero (2).svg)",
          "![External](https://example.invalid/remote.svg)", "```", "![code](sample.svg)", "```",
        ].join("\n") },
      ] }), { worker, generated });
      await page.waitForFunction(() => document.querySelectorAll("button img[src^=blob]").length === 2
        && [...document.querySelectorAll("button img[src^=blob]")].every(img => img.naturalWidth > 0));
      expect(requests.filter(r => r.imageInfo).map(r => r.filePath)).toEqual([picture]);
      expect(requests.every(r => r.name === "workspace.file.preview")).toBe(true);
      expect(external).toEqual([]);
      expect(await page.locator("iframe, object, embed").count()).toBe(0);
      expect(await page.evaluate(() => window.opened)).toEqual([]);
      await page.getByRole("button", { name: "Open image hero (2).svg", exact: true }).click();
      expect(await page.evaluate(() => window.opened)).toEqual([picture]);
      await page.evaluate(({ worker }) => window.show({ imageRoot: worker, entries: [
        { id: "history", kind: "assistant", text: "Here is the [drawing](hero (2).svg)" },
      ] }), { worker });
      // The previous turn has an image with the same name until React commits.
      await page.getByRole("button", { name: "drawing", exact: true }).waitFor();
      await page.getByRole("img", { name: "hero (2).svg" }).waitFor();
      expect(requests.filter(r => r.imageInfo)).toHaveLength(2);
      await page.evaluate(worker => window.show({ imageRoot: worker, entries: [
        { id: "examples", kind: "assistant", text: [
          "See `badge.svg`.", "", "| Asset | Result |", "| --- | --- |", "| Hero | ![](hero (2).svg) |",
        ].join("\n") },
      ] }), worker);
      await page.locator("td img").waitFor();
      await page.getByRole("img", { name: "badge.svg" }).waitFor();
      expect(await page.locator("button img[src^=blob]").count()).toBe(2);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

desktopTest("only resuming the matching run clears its paused transcript row", async () => {
  await withDesktop(`
    import { createRoot } from "react-dom/client";
    import { WorkspaceProvider, useWorkspace } from "./store/workspaceStore";
    import { TranscriptStream } from "./components/TranscriptStream";
    import { setAppearance } from "./appearance";
    setAppearance({language:"en"});
    function Fixture() {
      const { state } = useWorkspace();
      return <>
        <output>{state.entries.map(entry => entry.id).join(",")} | {state.statusText}</output>
        <TranscriptStream entries={state.entries} busy={state.busy} pendingInteraction={state.pendingInteraction}
          statusText={state.statusText} defaultSpeaker="ufoo" />
      </>;
    }
    createRoot(document.body).render(<WorkspaceProvider><Fixture /></WorkspaceProvider>);
  `, async (page, mount) => {
    await mount();
    await page.waitForFunction(() => Boolean(window.emit));
    await page.evaluate(() => {
      window.emit("transcript.append", { id: "user-a", kind: "user", text: "Build A" });
      window.emit("transcript.append", { id: "meta-a", kind: "turn_meta", turn_id: "a", turn_outcome: "paused", duration_ms: 5000 });
      window.emit("interaction.request", { id: "ask-a", taskRunId: "a", prompt: "Proceed?" });
      window.emit("status.set", { busy: true, text: "restarting daemon" });
    });
    const output = page.locator("output");
    await page.getByText("user-a,meta-a | restarting daemon", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.emit("transcript.remove", { only_outcome: "paused" });
      window.emit("transcript.remove", { turn_id: "b", only_outcome: "paused" });
      window.emit("status.set", { busy: true, text: "Thinking…" });
      window.emit("transcript.append", { id: "user-b", kind: "user", text: "Build B" });
    });
    await page.getByText("Build B", { exact: true }).waitFor();
    expect(await output.textContent()).toBe("user-a,meta-a,user-b | Thinking…");
    expect(await page.getByText("Waiting for reply · 5s", { exact: true }).count()).toBe(1);
    await page.evaluate(() => {
      window.emit("transcript.remove", { turn_id: "a", only_outcome: "paused" });
      window.emit("interaction.clear", { id: "ask-a" });
    });
    await page.getByText("user-a,user-b | Thinking…", { exact: true }).waitFor();
    expect(await page.getByText("Waiting for reply · 5s", { exact: true }).count()).toBe(0);
  });
}, 15000);

desktopTest("the first image click opens the requested document without requesting a default README", async () => {
  await withDesktop(`
    import { createRoot } from "react-dom/client";
    import { WorkspaceProvider, useWorkspace } from "./store/workspaceStore";
    import { RightInspector } from "./components/RightInspector";
    function Fixture() {
      const { openDocInInspector } = useWorkspace();
      return <><button onClick={() => openDocInInspector("snow.svg")}>Preview</button><RightInspector /></>;
    }
    createRoot(document.body).render(<WorkspaceProvider><Fixture /></WorkspaceProvider>);
  `, async (page, mount) => {
    await page.evaluate(() => {
      window.requests = [];
      window.command = async (name, payload) => {
        if (name !== "workspace.docs") return { ok: true };
        const file = payload.filePath || "README.md";
        window.requests.push(file);
        // The result may arrive before the corresponding snapshot event.
        const document = { path: file, content: file === "snow.svg" ? "Selected SVG" : "Default README" };
        return { ok: true, data: { projectRoot: "/fixture", files: [], selectedPath: file, document } };
      };
    });
    await mount();
    await page.locator("#workspace-inspector").waitFor();
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page.getByText("Selected SVG", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.requests)).toEqual(["snow.svg"]);
  });
}, 15000);
