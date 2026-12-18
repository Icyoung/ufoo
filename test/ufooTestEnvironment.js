"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { TestEnvironment } = require("jest-environment-node");

/**
 * Custom Node test environment that isolates each test suite in its own
 * ephemeral UFOO_HOME in BOTH the host worker process.env (inherited by
 * child_process.spawn/execFileSync) AND the Jest VM global.process.env.
 */
class UfooTestEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    this._prevHostHome = process.env.UFOO_HOME;
    this._prevHostRuntimeDir = process.env.UFOO_PROJECT_RUNTIME_DIR;
    this._testUfooHome = "";
  }

  async setup() {
    await super.setup();
    this._testUfooHome = fs.mkdtempSync(path.join(os.tmpdir(), "ufoo-test-home-"));
    process.env.UFOO_HOME = this._testUfooHome;
    delete process.env.UFOO_PROJECT_RUNTIME_DIR;
    if (this.global && this.global.process && this.global.process.env) {
      this.global.process.env.UFOO_HOME = this._testUfooHome;
      delete this.global.process.env.UFOO_PROJECT_RUNTIME_DIR;
    }
  }

  async teardown() {
    try {
      await super.teardown();
    } finally {
      if (this._prevHostHome === undefined) delete process.env.UFOO_HOME;
      else process.env.UFOO_HOME = this._prevHostHome;
      if (this._prevHostRuntimeDir === undefined) delete process.env.UFOO_PROJECT_RUNTIME_DIR;
      else process.env.UFOO_PROJECT_RUNTIME_DIR = this._prevHostRuntimeDir;
      if (this._testUfooHome) {
        fs.rmSync(this._testUfooHome, { recursive: true, force: true });
      }
    }
  }
}

module.exports = UfooTestEnvironment;
