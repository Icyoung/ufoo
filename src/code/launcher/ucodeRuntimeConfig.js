const fs = require("fs");
const path = require("path");
const { getUfooHome } = require("../../storage/home");
const { getWorkspacePaths } = require("../../storage/paths");
const { randomUUID } = require("crypto");
const { loadGlobalUcodeConfig } = require("../../config");

function readJson(filePath = "", fallback = {}) {
  if (!filePath) return fallback;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

function writeJson(filePath = "", data = {}, { mode = 0 } = {}) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Write to a temp file and rename so a crash mid-write cannot leave a
  // truncated JSON file behind.
  const tmpFile = `${filePath}.${process.pid}-${randomUUID()}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpFile, filePath);
  if (mode) {
    fs.chmodSync(filePath, mode);
  }
}

function resolveRuntimeValues({
  env = process.env,
  config = {},
  projectRoot = process.cwd(),
} = {}) {
  const root = path.resolve(projectRoot);
  const provider = String(env.UFOO_UCODE_PROVIDER || config.ucodeProvider || "").trim();
  const model = String(env.UFOO_UCODE_MODEL || config.ucodeModel || "").trim();
  const apiKey = String(env.UFOO_UCODE_API_KEY || config.ucodeApiKey || "").trim();
  const baseUrl = String(env.UFOO_UCODE_BASE_URL || config.ucodeBaseUrl || "").trim();
  const globalDefault = path.join(getUfooHome(env), "agent", "ucode", "config");
  const projectDefault = path.join(getWorkspacePaths(root).agentDir, "ucode", "config");
  const legacyDefault = path.join(getWorkspacePaths(root).agentDir, "ucode", "pi-agent");
  const agentDir = path.resolve(
    String(
      env.UFOO_UCODE_CONFIG_DIR
        || env.PI_CODING_AGENT_DIR
        || env.UFOO_UCODE_AGENT_DIR
        || config.ucodeAgentDir
        || (fs.existsSync(legacyDefault) ? legacyDefault
          : fs.existsSync(projectDefault) ? projectDefault
          : globalDefault)
    ).trim()
  );
  return {
    projectRoot: root,
    provider,
    model,
    apiKey,
    baseUrl,
    agentDir,
  };
}

function inspectUcodeRuntimeConfig({
  projectRoot = process.cwd(),
  env = process.env,
  loadConfigImpl = loadGlobalUcodeConfig,
} = {}) {
  const root = path.resolve(projectRoot);
  const config = loadConfigImpl();
  const resolved = resolveRuntimeValues({
    env,
    config,
    projectRoot: root,
  });
  const settingsFile = path.join(resolved.agentDir, "settings.json");
  const authFile = path.join(resolved.agentDir, "auth.json");
  const modelsFile = path.join(resolved.agentDir, "models.json");
  return {
    ...resolved,
    settingsFile,
    authFile,
    modelsFile,
    settingsExists: fs.existsSync(settingsFile),
    authExists: fs.existsSync(authFile),
    modelsExists: fs.existsSync(modelsFile),
  };
}

function prepareUcodeRuntimeConfig({
  projectRoot = process.cwd(),
  env = process.env,
  loadConfigImpl = loadGlobalUcodeConfig,
} = {}) {
  const inspection = inspectUcodeRuntimeConfig({
    projectRoot,
    env,
    loadConfigImpl,
  });

  const settings = readJson(inspection.settingsFile, {});
  if (inspection.provider) settings.defaultProvider = inspection.provider;
  if (inspection.model) settings.defaultModel = inspection.model;
  writeJson(inspection.settingsFile, settings);

  if (inspection.provider && inspection.apiKey) {
    const auth = readJson(inspection.authFile, {});
    auth[inspection.provider] = {
      type: "api_key",
      key: inspection.apiKey,
    };
    // auth.json carries API keys: keep it readable only by the owner.
    writeJson(inspection.authFile, auth, { mode: 0o600 });
  }

  if (inspection.provider && inspection.baseUrl) {
    const models = readJson(inspection.modelsFile, {});
    if (!models.providers || typeof models.providers !== "object" || Array.isArray(models.providers)) {
      models.providers = {};
    }
    const providerConfig = models.providers[inspection.provider];
    const nextProviderConfig = (providerConfig && typeof providerConfig === "object" && !Array.isArray(providerConfig))
      ? { ...providerConfig }
      : {};
    nextProviderConfig.baseUrl = inspection.baseUrl;
    models.providers[inspection.provider] = nextProviderConfig;
    writeJson(inspection.modelsFile, models);
  }

  return {
    ...inspection,
    env: {
      UFOO_UCODE_CONFIG_DIR: inspection.agentDir,
      PI_CODING_AGENT_DIR: inspection.agentDir,
    },
  };
}

module.exports = {
  resolveRuntimeValues,
  inspectUcodeRuntimeConfig,
  prepareUcodeRuntimeConfig,
};
