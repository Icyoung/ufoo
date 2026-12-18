"use strict";

const fs = require("fs");
const path = require("path");
const { getWorkspacePaths } = require("../../../storage/paths");
const { ensureProject, ensureControllerProject } = require("../../../storage/repositories/projectRepo");

/**
 * ufoo 初始化管理（v6 用户级存储：不往项目目录写入任何运行时文件）
 */
class UfooInit {
  constructor(repoRoot) {
    this.repoRoot = repoRoot;
  }

  /**
   * 初始化项目工作区（存储于 ~/.ufoo/workspaces/<slug>-<8hex>/）
   */
  async init(options = {}) {
    const targets = (options.targets || options.modules || "context")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const project = options.project || process.cwd();
    const globalController = options.globalController === true;

    console.log("=== ufoo init ===");
    console.log(`Project directory: ${project}`);
    console.log(`Targets: ${targets.join(", ")}`);
    console.log();

    this.initCore(project, { globalController });

    for (const target of targets) {
      switch (target) {
        case "context":
          this.initContext(project);
          break;
        case "bus":
          await this.initBus(project);
          break;
        default:
          console.error(`Unknown init target: ${target}`);
      }
    }

    console.log();
    console.log("✓ Initialization complete");
  }

  /**
   * 初始化用户级 workspace 数据目录并在 SQLite 注册项目
   */
  initCore(project, options = {}) {
    console.log("[core] Initializing user-scoped ufoo workspace...");
    const globalController = options.globalController === true;
    if (globalController) {
      ensureControllerProject();
    } else {
      ensureProject(project);
    }

    const paths = getWorkspacePaths(project);
    fs.mkdirSync(paths.ufooDir, { recursive: true });
    fs.mkdirSync(paths.memoryDir, { recursive: true });
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    console.log("[core] Done");
  }

  /**
   * 初始化 context
   */
  initContext(project) {
    console.log("[context] Initializing decision-only context...");
    const paths = getWorkspacePaths(project);
    const targetDir = paths.contextDir;
    const decisionsDir = paths.decisionsDir;
    const indexFile = path.join(targetDir, "decisions.jsonl");

    fs.mkdirSync(decisionsDir, { recursive: true });
    if (!fs.existsSync(indexFile)) {
      fs.writeFileSync(indexFile, "", "utf8");
    }
    console.log("[context] Done");
  }

  /**
   * 初始化 bus
   */
  async initBus(project) {
    console.log("[bus] Initializing bus...");
    const EventBus = require("../../../coordination/bus");
    const bus = new EventBus(project);

    try {
      await bus.init();
      console.log("[bus] Done");
    } catch (err) {
      console.error(`[bus] Error: ${err.message}`);
    }
  }
}

module.exports = UfooInit;
