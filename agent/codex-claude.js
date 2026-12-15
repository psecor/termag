'use strict';

const CLAUDE_PROFILE = /^us\.anthropic\.claude-[a-z0-9][a-z0-9.:-]{0,100}$/;
const PROXY_ORIGIN = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/(127\.0\.0\.1|localhost))(:\d+)?$/;

function isClaudeCodexProfile(model) {
  return typeof model === 'string' && CLAUDE_PROFILE.test(model);
}

function codexClaudeModel(model) {
  return isClaudeCodexProfile(model) ? model : null;
}

function claudeProxyOrigin(url) {
  const origin = typeof url === 'string' ? url.replace(/\/$/, '') : '';
  return PROXY_ORIGIN.test(origin) ? origin : null;
}

function claudeResponsesReady() {
  try {
    require('./claude-responses/adapter');
    return true;
  } catch {
    return false;
  }
}

module.exports = { isClaudeCodexProfile, codexClaudeModel, claudeProxyOrigin, claudeResponsesReady };
