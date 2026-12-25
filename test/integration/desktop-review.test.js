"use strict";

// This fixture never connects to a daemon or checkout.
const path = require("node:path");
const { desktopBrowser, launchDesktopBrowser } = require("./desktopBrowser");
const desktopTest = desktopBrowser || process.env.UFOO_TEST_DESKTOP_REVIEW === "1" ? test : test.skip;

desktopTest("a review recovers lost replies and opens on a passive target, including when a question arrives", async () => {
  const src = path.resolve(__dirname, "../../apps/desktop/src");
  const esbuild = require(require.resolve("esbuild", { paths: [src] }));
  const { outputFiles } = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: src, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { ChangeReviewProvider, ReviewEntry } from "./reviews/ChangeReview";
      import { setAppearance } from "./appearance";
      setAppearance({ language: "en" });
      createRoot(document.body).render(<ChangeReviewProvider>
        <ReviewEntry message="" disabled={false} />
      </ChangeReviewProvider>);
    ` },
    plugins: [{ name: "isolated-review", setup(build) {
      build.onResolve({ filter: /\/(workspaceStore|ufooClient)$/ }, args => ({ path: args.path, namespace: "mock" }));
      build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `
        export const useWorkspace = () => window.fixture;
        export const ufooBridge = { sendCommand: async (name, data) => name === "workspace.review" ? window.send(data) : { ok: true } };
      ` }));
    } }],
  });
  const browser = await launchDesktopBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.evaluate(() => {
      window.fixture = { state: { scope: "project", activeRoot: "/fixture", connected: true, transportMode: "tauri" },
        selectProjectMain: async root => { window.opened = root; },
        notifyToast: text => { window.toast = text; } };
      window.actions = [];
      window.send = ({ operation, approved }) => {
        if (operation === "commit_status") return { ok: true, run: window.run || null };
        window.actions.push({ operation, approved });
        if (operation === "commit_start") {
          window.run = { id: "fixture", worktreeRoot: "/fixture", status: "active", phase: "scope", revision: 1, files: [], choices: [], branch: "main" };
        } else if (operation === "commit_decide") {
          window.run = { ...window.run, revision: 3, status: "completed", gate: null, sha: "0123456789" };
        }
        throw "Command timed out";
      };
    });
    await page.addScriptTag({ content: outputFiles[0].text });
    const button = name => page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog");
    const focus = () => page.evaluate(() => document.activeElement.id);
    await button("Auto review & commit").click();
    await button("Review in progress").click();
    await dialog.getByText("Matching changes to your request").waitFor();
    expect(await dialog.getByRole("status", { name: "In progress" }).getAttribute("data-motion")).toBe("loading");
    expect(await focus()).toBe("review-title");
    await page.evaluate(() => {
      const changes = ["Export reports", "Export reports", "Import settings"].map((purpose, index) =>
        ({ id: "c" + index, path: "src/" + index, action: "clarify", source: "unstaged", line: 1, purpose }));
      window.run = { ...window.run, revision: 2, status: "needs_you", phase: "gate", gate: { token: "token", changes },
        choices: [...changes, { id: "matched", action: "include" }, { id: "blocked", action: "exclude", risk: "sensitive" }] };
      window.dispatchEvent(new Event("focus"));
    });
    await dialog.getByText("2 optional tasks").waitFor();
    expect(await focus()).toBe("review-title");
    await page.keyboard.press("Enter");
    expect(await dialog.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await button("Decision required").click();
    expect(await focus()).toBe("review-title");
    await dialog.getByText("2 optional tasks").click();
    await dialog.getByRole("checkbox", { name: "Export reports" }).check();
    await button("Confirm scope and continue").click();
    await dialog.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.actions)).toEqual([
      { operation: "commit_start" }, { operation: "commit_decide", approved: ["c0", "c1"] },
    ]);
    expect(await page.evaluate(() => window.toast)).toContain("01234567");
    await page.evaluate(() => {
      window.run = { id: "failed", worktreeRoot: "/fixture", status: "failed", phase: "stopped", revision: 1, files: [],
        choices: [{ id: "c5", action: "exclude", path: "lib.rs", line: 1, source: "unstaged", risk: "sensitive",
          evidence: { rule: "assignment", line: 34 } }], branch: "main", failure: "repair_failed", round: 1, findings: ["A missing dependency"] };
      window.plans = [];
      window.send = ({ operation, id, retryTaskRunId }) => {
        if (operation === "commit_status") return { ok: true, run: window.run };
        window.plans.push({ operation, id, retryTaskRunId });
        if (window.plans.length === 1) return { ok: false, code: "plan_unavailable" };
        if (window.plans.length === 2) {
          window.run = { ...window.run, revision: 2, plan: { status: "queued", taskRunId: "task-one" } };
          throw "Lost reply";
        }
        if (retryTaskRunId === "task-one") window.run = { ...window.run, revision: 3, plan: { status: "running", taskRunId: "task-two" } };
        return { ok: true, run: window.run };
      };
      window.dispatchEvent(new Event("focus"));
    });
    await button("Latest review").click();
    const plan = button("Ask ufoo for a repair plan");
    await plan.waitFor();
    expect(await focus()).toBe("review-title");
    await dialog.getByText("A missing dependency").waitFor();
    await dialog.getByText("Blocked changes · 1").click();
    await dialog.getByText("lib.rs:34").waitFor();
    await dialog.getByText("Possible hardcoded credential").waitFor();
    await plan.click();
    await dialog.getByText("Could not send the report to ufoo. Try again.").waitFor();
    expect(await page.evaluate(() => window.opened)).toBeUndefined();
    await plan.click();
    await dialog.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.opened)).toBe("/fixture");
    expect(await page.evaluate(() => window.plans)).toEqual([
      { operation: "commit_plan", id: "failed" }, { operation: "commit_plan", id: "failed" },
    ]);
    await button("Latest review").click();
    expect(await dialog.getByRole("status", { name: "Queued" }).getAttribute("data-motion")).toBe("queueing");
    await button("Open ufoo chat").waitFor();
    await page.evaluate(() => {
      window.run.plan.status = "failed";
      window.dispatchEvent(new Event("focus"));
    });
    await button("Retry repair plan").click();
    await dialog.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.plans.at(-1))).toEqual({ operation: "commit_plan", id: "failed", retryTaskRunId: "task-one" });
    await page.evaluate(() => {
      window.run.plan.status = "completed";
      window.dispatchEvent(new Event("focus"));
    });
    await button("Latest review").click();
    await button("View repair plan").click();
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(() => {
      window.opened = "";
      window.send = ({ operation }) => operation === "commit_status"
        ? { ok: true, run: window.run }
        : new Promise(resolve => { window.reply = () => resolve({ ok: true, run: window.run }); });
    });
    await button("Latest review").click();
    await button("View repair plan").click();
    await page.waitForFunction(() => typeof window.reply === "function");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(() => window.reply());
    await button("Auto review & commit").waitFor();
    expect(await page.evaluate(() => window.opened)).toBe("");
    await page.evaluate(() => {
      window.run = { ...window.run, id: "timed-out", revision: 8, failure: "worker_timeout", round: 0,
        findings: undefined, plan: undefined, summary: "Earlier scope only" };
      window.retries = [];
      window.send = ({ operation, worktreeRoot, retryOf }) => {
        if (operation === "commit_status") return { ok: true, run: window.run };
        window.retries.push({ operation, worktreeRoot, retryOf });
        window.run = { ...window.run, id: "new-run", revision: 1, status: "active", phase: "scope", failure: undefined };
        throw "Lost reply";
      };
      window.dispatchEvent(new Event("focus"));
    });
    await button("Latest review").click();
    await dialog.getByText("Review timed out before the group returned a verdict. No commit was made.").waitFor();
    expect(await dialog.getByText("Earlier scope only").count()).toBe(0);
    expect(await button("Ask ufoo for a repair plan").count()).toBe(0);
    expect(await focus()).toBe("review-title");
    await button("Review and commit again").click();
    await dialog.getByText("Matching changes to your request").waitFor();
    expect(await page.evaluate(() => window.retries)).toEqual([
      { operation: "commit_start", worktreeRoot: "/fixture", retryOf: "timed-out" },
    ]);
  } finally {
    await browser.close();
  }
}, 30000);
