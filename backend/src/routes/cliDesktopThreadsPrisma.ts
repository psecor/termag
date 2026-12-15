/** routes/cliDesktopThreads.ts over the database (services/desktopThreads.ts). */
import { prisma } from '../db';
import { getTranscriptStoreConfig } from '../services/chatTranscriptStore';
import type { CliUser } from '../services/cliStore';
import {
  DesktopThreadInputError, deviceName, finishReply, forgetDevice, forgetThread, isDesktopThreadId, isDeviceKey,
  pullReplies, registerDevice, saveThread, seeDevice, threadUpload,
} from '../services/desktopThreads';
import { desktopMacThreadsEnabled } from '../services/desktopThreadsFlag';
import type { CliDesktopThreads } from './cliDesktopThreads';
import type { RouteResult } from './routeResult';

const BAD_KEY: RouteResult = { status: 400, body: { error: "The Mac's key is letters, digits, - and _, 8 to 64 of them", code: 'invalid_request' } };
const BAD_THREAD: RouteResult = { status: 400, body: { error: 'No such thread id', code: 'invalid_request' } };
const NO_DEVICE: RouteResult = { status: 404, body: { error: 'This Mac is not registered; register it first', code: 'no_device' } };
const STORE_OFF: RouteResult = { status: 503, body: { error: 'This termag keeps no copies: it has no transcript key', code: 'store_off' } };

function refusal(err: unknown): RouteResult {
  if (err instanceof DesktopThreadInputError) return { status: err.status, body: { error: err.message, code: err.code } };
  throw err;
}

export function createPrismaCliDesktopThreads(): CliDesktopThreads {
  return {
    async enabled(user: CliUser) {
      const row = await prisma.user.findUnique({ where: { id: user.id } });
      return !!row && await desktopMacThreadsEnabled(row);
    },
    async register(user, key, body) {
      if (!isDeviceKey(key)) return BAD_KEY;
      try {
        const name = deviceName((body as { name?: unknown } | null)?.name);
        const device = await registerDevice(user.id, key, name);
        return { status: 200, body: { device: { key: device.key, name: device.name } } };
      } catch (err) { return refusal(err); }
    },
    async forget(user, key) {
      if (!isDeviceKey(key)) return BAD_KEY;
      return { status: 200, body: { deleted: await forgetDevice(user.id, key) } };
    },
    async saveThread(user, key, threadId, body) {
      if (!isDeviceKey(key)) return BAD_KEY;
      if (!isDesktopThreadId(threadId)) return BAD_THREAD;
      const cfg = getTranscriptStoreConfig();
      if (!cfg) return STORE_OFF;
      const device = await seeDevice(user.id, key);
      if (!device) return NO_DEVICE;
      try {
        const saved = await saveThread(cfg, { userId: user.id, deviceId: device.id }, threadId, threadUpload(body));
        return { status: 200, body: { bytes: saved.bytes, entryCount: saved.entryCount } };
      } catch (err) { return refusal(err); }
    },
    async forgetThread(user, key, threadId) {
      if (!isDeviceKey(key)) return BAD_KEY;
      if (!isDesktopThreadId(threadId)) return BAD_THREAD;
      const device = await seeDevice(user.id, key);
      if (!device) return NO_DEVICE;
      return { status: 200, body: { deleted: await forgetThread(device.id, threadId) } };
    },
    async pull(user, key) {
      if (!isDeviceKey(key)) return BAD_KEY;
      const device = await seeDevice(user.id, key);
      if (!device) return NO_DEVICE;
      const replies = await pullReplies(device.id);
      return { status: 200, body: { replies: replies.map(r => ({ id: r.id, threadId: r.threadId, text: r.text, createdAt: r.createdAt.toISOString() })) } };
    },
    async finish(user, key, replyId, body) {
      if (!isDeviceKey(key)) return BAD_KEY;
      const device = await seeDevice(user.id, key);
      if (!device) return NO_DEVICE;
      const error = (body as { error?: unknown } | null)?.error;
      const done = await finishReply(device.id, replyId, { error: typeof error === 'string' ? error : null });
      return done ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'No such reply waiting for this Mac', code: 'not_found' } };
    },
  };
}
