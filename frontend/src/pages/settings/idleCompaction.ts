// Settings > Chat, Idle compaction: the words both
// Settings pages show. The server leaves user.idleCompaction out while
// chat-idle-compaction-enabled is off for this person, and both pages then
// leave the switch out.
export const IDLE_COMPACTION_TITLE = 'Idle compaction';

const IDLE_COMPACTION_ABOUT =
  'When a long Claude chat has been idle for almost an hour, compact it before its cache expires. Your next message then rereads a short summary, not the whole conversation, which costs much less. Only chats over 150k tokens, and only while nothing is running.';

/** The switch's help text. It says Full access chats are left out unless they aren't for this person (user.idleCompactionFullAccess). */
export const idleCompactionMeta = (fullAccess: boolean | undefined): string =>
  fullAccess === true ? IDLE_COMPACTION_ABOUT : `${IDLE_COMPACTION_ABOUT} Full access chats aren't compacted while idle.`;
