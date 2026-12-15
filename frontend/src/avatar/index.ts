// The avatar module's public surface. Screens import from here only: the
// component, the page-level config and the types. Renderers, their data and
// the registry stay private to this directory (README.md).
export { AgentAvatar, type AgentAvatarProps } from './AgentAvatar';
export { AvatarConfigProvider, type AvatarConfig } from './AvatarConfig';
export { avatarStill } from './registry';
export { AVATAR_STATES, type AvatarIdentity, type AvatarMotion, type AvatarState, type AvatarStillProps } from './types';
