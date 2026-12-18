"use strict";

const { getWorkspacePaths } = require("../../storage/paths");

function getUfooPaths(projectRoot, options = {}) {
  return getWorkspacePaths(projectRoot, options);
}

module.exports = {
  getUfooPaths,
};
