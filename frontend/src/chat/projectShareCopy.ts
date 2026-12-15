// What a project's Share files… says (Project settings, ProjectSettings.tsx; the dialog, ProjectMenu.tsx
// ProjectShareDialog): it shares the project's Project files, and on the project that sessions without a repository
// join (UserProjectView.collectsRepoless, usually Scratch) that means every such session's files.

/** Share files…'s hint, as a space head's Share space says what it shares (chat/spaceShare.ts). */
export const shareHint = (project: string) => `People and boxes with access to ${project}'s files`;

/**
 * The same hint on the project that sessions without a repository join when they name no project
 * (UserProjectView.collectsRepoless, usually Scratch): its files are every such session's.
 */
export const REPOLESS_SHARE_HINT = 'Every session you start without a repository keeps its files here';

/** What Share files… on that project says first, before anyone is added: who would see what, and what to do instead. */
export const repolessShareWarning = (project: string) =>
  `${project}'s files are the files of every session you start without a repository, so anyone you add here can open all of them. To share one piece of work, give it a project of its own with New project.`;
