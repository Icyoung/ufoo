"use strict";

const { createCodingCapability } = require("./coding");
const { createMainPlanningCapability } = require("./planning/main");
const { createSkillsCapability } = require("./skills");
const { createAgentManagementCapability } = require("./agentManagement");
const { createAgentRoutingCapability } = require("./agentRouting");
const { createProjectDiscoveryCapability } = require("./projectDiscovery");
const { createSharedMemoryCapability } = require("./sharedMemory");
const { createTaskReportsCapability } = require("./taskReports");
const { createGroupsCapability } = require("./groups");
const { createMissionsCapability } = require("./missions");
const { createSchedulingCapability } = require("./scheduling");
const { createGlobalRoutingCapability } = require("./globalRouting");

const { createTurnRecallCapability } = require("./turnRecall");
const { createBrowserCapability } = require("./browser");
const { createMacCapability } = require("./mac");
const { createImageGenerationCapability } = require("./imageGeneration");
const { createMcpCapability } = require("./mcp");

function createMainCapabilities(host) {
  return [createCodingCapability(), createMainPlanningCapability(), createSkillsCapability(), createTurnRecallCapability(host, { defaultNamespace: "main" }), createBrowserCapability(), createMacCapability(),
    createImageGenerationCapability(), createMcpCapability(), createAgentManagementCapability(host), createAgentRoutingCapability(host), createProjectDiscoveryCapability(host),
    createSharedMemoryCapability(host), createTaskReportsCapability(host), createGroupsCapability(host), createMissionsCapability(host), createSchedulingCapability(host)];
}
function createGlobalCapabilities(host) {
  return [createProjectDiscoveryCapability(host), createGlobalRoutingCapability(host)];
}

module.exports = { createMainCapabilities, createGlobalCapabilities, createTurnRecallCapability };
