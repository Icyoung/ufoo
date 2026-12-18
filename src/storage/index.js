"use strict";

const home = require("./home");
const db = require("./db");
const paths = require("./paths");
const uiStateRepo = require("./repositories/uiStateRepo");
const projectRepo = require("./repositories/projectRepo");
const sessionRepo = require("./repositories/sessionRepo");
const processRepo = require("./repositories/processRepo");
const groupRepo = require("./repositories/groupRepo");
const treeQuery = require("./repositories/treeQuery");

module.exports = {
  ...home,
  ...db,
  ...paths,
  ...uiStateRepo,
  ...projectRepo,
  ...sessionRepo,
  ...processRepo,
  ...groupRepo,
  ...treeQuery,
};
