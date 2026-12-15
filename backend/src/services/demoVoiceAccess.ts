import { prisma } from '../db';
import { boolVariation, boolVariationOrUnknown } from './featureFlags';

export type DemoVoiceAccess = (userId: string) => Promise<boolean>;
export type DemoVoiceEligibility = (userId: string) => Promise<boolean | null>;

// IDs come from an authenticated principal or a server-issued chat context.
async function lookupDemoVoiceAccess(userId: string, evaluate: (user: Parameters<typeof boolVariation>[1]) => Promise<boolean | null>): Promise<boolean | null> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true,
        earlyAccess: true, earlyAccessOff: true, suspendedAt: true,
      },
    });
    if (!user || user.suspendedAt) return false;
    return await evaluate(user);
  } catch {
    return null;
  }
}

export const demoVoiceEligibility: DemoVoiceEligibility = userId =>
  lookupDemoVoiceAccess(userId, user => boolVariationOrUnknown('demo-voice-enabled', user, false));
export const demoVoiceEnabled: DemoVoiceAccess = async userId =>
  await lookupDemoVoiceAccess(userId, user => boolVariation('demo-voice-enabled', user, false)) === true;

// Every checkout on a managed box shares the owner's Unix account. Include
// archived projects because their files and processes can still be on disk.
export async function privateDemoVoiceBox(userId: string, boxId: string): Promise<boolean> {
  return !!await prisma.instance.findFirst({
    where: {
      id: boxId, userId, kind: 'ec2', status: 'ready',
      projects: { none: { OR: [
        { userId: { not: userId } },
        { kind: 'space-orchestrator' }, // Space Slack dispatch can reach this project without a ProjectShare.
        { shares: { some: {} } },
        { invites: { some: { status: 'pending' } } },
        { chatMembers: { some: { userId: { not: userId }, status: { in: ['invited', 'joined'] } } } },
        { userProject: { is: { OR: [
          { userId: { not: userId } }, { teamAt: { not: null } },
          { members: { some: { userId: { not: userId } } } },
          { invites: { some: {} } },
        ] } } },
      ] } },
    },
    select: { id: true },
  }).catch(() => null);
}
