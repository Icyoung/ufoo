"use strict";

const { desktopBrowser, withDesktop } = require("./desktopBrowser");
const desktopTest = desktopBrowser || process.env.UFOO_TEST_WEBKIT_EXECUTABLE ? test : test.skip;
const mobile = { viewport: { width: 390, height: 844 }, hasTouch: true };

desktopTest("mobile mission decisions require an explicit action and a matching receipt", async () => {
  await withDesktop(`
    import { createRoot } from "react-dom/client";
    import { ApprovalInbox, ApprovalInboxButton } from "./components/ApprovalInbox";
    import { useWorkspace, WorkspaceProvider } from "./store/workspaceStore";
    import { setAppearance } from "./appearance";
    setAppearance({ language: "en" });
    function Phone() {
      const { state } = useWorkspace();
      return <><ApprovalInboxButton mobile />{state.approvalInboxOpen && <ApprovalInbox />}</>;
    }
    createRoot(document.body).render(<WorkspaceProvider><Phone /></WorkspaceProvider>);
  `, async (page, mount) => {
    await mount();
    await page.waitForFunction(() => Boolean(window.emit));
    await page.evaluate(() => {
      window.calls = [];
      window.command = async (name, input) => {
        window.calls.push({ name, ...input });
        if (window.calls.length === 2) return { ok: true, mission_id: "other", action: "approve" };
        if (input.mission_action === "approve") window.emit("interaction.clear", { queue: [] });
        return { ok: true, mission_id: "m1", action: input.mission_action };
      };
      window.emit("interaction.clear", { queue: [{
        id: "mission:m1:b1", kind: "mission_blocker", missionId: "m1", stepId: "s1", blocker: { id: "b1" },
        projectRoot: "/fixture", prompt: "Continue with this step?",
        options: [{ key: "approve", label: "Approve" }, { key: "pause", label: "Pause" }],
      }] });
    });
    await page.getByRole("button", { name: "Open Approval Inbox (1)" }).tap();
    await page.getByRole("button", { name: "Add note" }).tap();
    await page.getByRole("textbox").fill("approve");
    await page.getByRole("button", { name: "Save note" }).tap();
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    await approve.tap();
    expect(await page.getByRole("alert").textContent()).toContain("Action not confirmed");
    await approve.tap();
    await page.getByText("All caught up").waitFor();
    expect(await page.getByRole("button", { name: /Open Approval Inbox/ }).count()).toBe(0);
    const common = { name: "interaction.respond", id: "mission:m1:b1", cancelled: false };
    expect(await page.evaluate(() => window.calls)).toEqual([
      { ...common, text: "approve", mission_action: "note" },
      { ...common, text: "", mission_action: "approve" },
      { ...common, text: "", mission_action: "approve" },
    ]);
  }, mobile);
}, 15000);

desktopTest("mobile choices show failures, block duplicate taps and only clear a confirmed question", async () => {
  await withDesktop(`
    import { createRoot } from "react-dom/client";
    import { AskInteractionDock } from "./components/AskInteractionDock";
    import { useWorkspace, WorkspaceProvider } from "./store/workspaceStore";
    import { setAppearance } from "./appearance";
    setAppearance({ language: "en" });
    function Chat() {
      const { state, respondInteraction } = useWorkspace();
      const item = state.pendingInteraction;
      return <AskInteractionDock interaction={item} onRespond={answer => respondInteraction(item.id, answer)} />;
    }
    createRoot(document.body).render(<WorkspaceProvider><Chat /></WorkspaceProvider>);
  `, async (page, mount) => {
    await mount();
    await page.waitForFunction(() => Boolean(window.emit));
    await page.evaluate(() => {
      window.calls = [];
      window.command = async (name, input) => {
        window.calls.push({ name, ...input });
        if (window.calls.length === 1) return { ok: false, error: "Invalid choice" };
        if (window.calls.length === 2) return {};
        return new Promise(resolve => { window.confirmReply = () => resolve({ ok: true, interaction_id: input.id }); });
      };
      const queue = ["First", "Second"].map(id => ({ id, kind: "choice", prompt: id, options: [{ key: "a", label: "Use " + id }] }));
      window.emit("interaction.request", { ...queue[0], queue });
    });
    const first = page.getByRole("button", { name: /Use First/ });
    await first.tap();
    expect(await page.getByRole("alert").textContent()).toBe("Invalid choice");
    await first.tap();
    await page.getByRole("alert").filter({ hasText: "Response not confirmed" }).waitFor();
    await first.tap();
    await page.getByRole("status").waitFor();
    expect(await first.isDisabled()).toBe(true);
    await first.tap({ force: true });
    expect(await page.evaluate(() => window.calls)).toEqual(Array(3).fill({
      name: "interaction.respond", id: "First", text: "a", cancelled: false,
    }));
    await page.evaluate(() => window.confirmReply());
    await page.getByRole("button", { name: /Use Second/ }).waitFor();
    expect(await page.getByRole("alert").count()).toBe(0);
  }, mobile);
}, 15000);
