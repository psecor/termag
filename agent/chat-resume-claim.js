'use strict';
/**
 * The `chat-resume-claim` RPC (Open in full UI): the frame the orchestrator
 * sends, turned into chat-runner.js `claimResume`'s options. Kept beside
 * agent.js's message switch, in one place, so the RPC boundary itself can be
 * tested (chat-resume-claim.test.js): every field a frame carries must reach
 * `claimResume`, and a field left out is dropped without a sound.
 *
 * `files` is that kind of field (project-files-v1): the chat's Project files
 * and My files destinations, which the resume launcher exports as
 * TERMAG_SPACE and TERMAG_MY_FILES. Without it a Lab resume clears them and
 * never restores the chat's own, so `termag space put --mine` cannot use them.
 * chat-send passes the same field the same way.
 */

/** The options `claimResume` takes, from an RPC frame. */
function resumeClaimOptions(msg, remapPath) {
  return {
    cwd: remapPath(msg.cwd),
    permissionMode: msg.permissionMode,
    backend: msg.backend, model: msg.model, fastModel: msg.fastModel, context: msg.context, models: msg.models,
    toolSearch: msg.toolSearch === true,
    // chat-backend-fallback-v1: a defaulted chat's Claude fallback, where Fireworks can't start (chat-runner.js backendOf).
    backendFallback: msg.backendFallback,
    // The pane's telemetry resource names them (chat-runner.js chatTelemetryEnv); an older orchestrator sends neither.
    project: msg.project, workstream: msg.workstream,
    engine: msg.engine, codexGateway: msg.codexGateway, ownerTurn: msg.ownerTurn === true,
    brokerMcp: msg.brokerMcp,
    // project-files-v1: the resumed pane's Project files and My files, for its TERMAG_SPACE and TERMAG_MY_FILES.
    files: msg.files,
  };
}

/** The RPC case: claim the chat and answer with the line to type. */
async function chatResumeClaim({ chats, respond, ws, requestId, remapPath }, msg) {
  return respond(ws, requestId, await chats.claimResume(msg.chatKey, resumeClaimOptions(msg, remapPath)));
}

module.exports = { chatResumeClaim, resumeClaimOptions };
