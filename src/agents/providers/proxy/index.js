"use strict";

const {
  createProviderProxyServer,
  getSharedProviderProxy,
  closeAllSharedProviderProxies,
} = require("./providerProxyServer");
const { handleAnthropicMessages } = require("./anthropicToUpstream");
const { handleResponsesRequest } = require("./responsesToUpstream");
const messageBridge = require("./messageBridge");

module.exports = {
  createProviderProxyServer,
  getSharedProviderProxy,
  closeAllSharedProviderProxies,
  handleAnthropicMessages,
  handleResponsesRequest,
  ...messageBridge,
};
