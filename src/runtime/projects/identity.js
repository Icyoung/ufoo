"use strict";

const path = require("path");
const { canonicalProjectRoot, trimTrailingSlashes } = require("./projectId");
const {
  canonicalPath,
  getControllerDir,
  resolveControllerRoot,
  isControllerRoot,
} = require("../../storage/home");

function normalizeProjectRoot(projectRoot) {
  const input = String(projectRoot || "").trim();
  if (!input) return "";
  try {
    return canonicalProjectRoot(input);
  } catch {
    return trimTrailingSlashes(path.resolve(input));
  }
}

function resolveGlobalControllerProjectRoot() {
  return resolveControllerRoot();
}

function resolveGlobalControllerUfooDir() {
  return canonicalPath(getControllerDir());
}

function isGlobalControllerProjectRoot(projectRoot) {
  return isControllerRoot(projectRoot);
}

module.exports = {
  normalizeProjectRoot,
  resolveGlobalControllerProjectRoot,
  resolveGlobalControllerUfooDir,
  isGlobalControllerProjectRoot,
};
