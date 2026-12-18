"use strict";

// Opt in with UFOO_TEST_DESKTOP_BROWSER=webkit or chrome. Both use disposable
// contexts. Chrome also supports pointer tests on a locked macOS desktop.
const desktopBrowser = process.env.UFOO_TEST_DESKTOP_BROWSER;

function launchDesktopBrowser() {
  const { chromium, webkit } = require("playwright");
  if (desktopBrowser === "chrome") return chromium.launch({ channel: "chrome", headless: true });
  if (desktopBrowser && desktopBrowser !== "webkit") throw new Error("Expected webkit or chrome");
  return webkit.launch({ executablePath: process.env.UFOO_TEST_WEBKIT_EXECUTABLE || undefined });
}

module.exports = { desktopBrowser, launchDesktopBrowser };
