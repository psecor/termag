import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'net';
import { createRequire } from 'module';
import { WebSocketServer, WebSocket } from 'ws';
import { holdFramesUntilReady } from './socketHandoff';
import { TOKEN_REFUSAL_REASONS } from './agentWsRefusals';

// The agent's own redial policy, so the refusal close is checked end to end
// against the code and reason the agent keys its backoff on (agent/agent-dial.js).
const agentDial = createRequire(import.meta.url)('../../../agent/agent-dial.js') as {
  refusedForToken: (code: number, reason: string) => boolean;
  redialDelayMs: (code: number, drainCloses: number, intervalSeconds: number, random: () => number, tokenRefusals: number) => number;
};

const SETUP_MS = 20;
const DELIVERY_TIMEOUT_MS = 300;

const servers: WebSocketServer[] = [];
const clients: WebSocket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startServer(onConnection: (ws: WebSocket) => void): Promise<number> {
  const wss = new WebSocketServer({ port: 0 });
  servers.push(wss);
  wss.on('connection', onConnection);
  await new Promise<void>(resolve => wss.once('listening', () => resolve()));
  return (wss.address() as AddressInfo).port;
}

function connect(port: number, onOpen: (client: WebSocket) => void): WebSocket {
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  clients.push(client);
  client.on('open', () => onOpen(client));
  return client;
}

describe('holdFramesUntilReady', () => {
  it('delivers a frame that arrives while setup is still running', async () => {
    const received: string[] = [];
    let sawFrame: () => void = () => {};
    const frameSeen = new Promise<void>(resolve => { sawFrame = resolve; });

    const port = await startServer(ws => {
      void holdFramesUntilReady(ws, async () => {
        await delay(SETUP_MS);
        ws.on('message', raw => {
          received.push(raw.toString());
          sawFrame();
        });
      });
    });

    connect(port, client => client.send('hello-from-client'));
    await Promise.race([frameSeen, delay(DELIVERY_TIMEOUT_MS)]);

    expect(received).toEqual(['hello-from-client']);
  });

  it('loses the same frame when setup runs without holdFramesUntilReady', async () => {
    const received: string[] = [];

    const port = await startServer(async ws => {
      await delay(SETUP_MS);
      ws.on('message', raw => received.push(raw.toString()));
    });

    connect(port, client => client.send('hello-from-client'));
    await delay(DELIVERY_TIMEOUT_MS);

    expect(received).toEqual([]);
  });

  it('every token close reason /ws/agent sends is one the agent backs off on', () => {
    // index.ts sends THESE constants (TOKEN_REFUSAL_REASONS) as the /ws/agent
    // 1008 reason. The agent keys its backoff on the strings themselves, so a
    // production reason that stops matching one of them silently stops the
    // backoff; this asserts the handover without re-typing a reason here.
    for (const reason of Object.values(TOKEN_REFUSAL_REASONS)) {
      expect(agentDial.refusedForToken(1008, reason)).toBe(true);
    }
  });

  it("carries a refusal close through the hold, and the agent backs off on it", async () => {
    // The two halves were tested apart: holdFramesUntilReady keeps a socket
    // readable (above), and agent-dial keys the redial on a 1008 reason. Here
    // the server closes with the reason the handler actually sends — the same
    // TOKEN_REFUSAL_REASONS constant index.ts passes to `refuse`, so changing
    // production's reason changes what this client sees and breaks the check —
    // and the agent's policy reads the close the client actually saw.
    const port = await startServer(ws => {
      void holdFramesUntilReady(ws, async () => {
        await delay(SETUP_MS);
        ws.close(1008, TOKEN_REFUSAL_REASONS.invalidOrRevoked);
      });
    });

    const closed = await Promise.race([
      new Promise<{ code: number; reason: string }>(resolve => {
        const client = new WebSocket(`ws://127.0.0.1:${port}`);
        clients.push(client);
        client.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      }),
      delay(DELIVERY_TIMEOUT_MS).then(() => null),
    ]);
    if (!closed) throw new Error('the held socket never delivered its close frame');

    expect(closed).toEqual({ code: 1008, reason: TOKEN_REFUSAL_REASONS.invalidOrRevoked });
    expect(agentDial.refusedForToken(closed.code, closed.reason)).toBe(true);
    const noJitter = () => 0;
    expect(agentDial.redialDelayMs(closed.code, 0, 5, noJitter, 1)).toBe(5_000);
    expect(agentDial.redialDelayMs(closed.code, 0, 5, noJitter, 2)).toBe(10_000);
  });

  it('leaves the socket readable when setup rejects', async () => {
    const received: string[] = [];
    let sawBothFrames: () => void = () => {};
    const bothSeen = new Promise<void>(resolve => { sawBothFrames = resolve; });

    const port = await startServer(ws => {
      holdFramesUntilReady(ws, async () => {
        await delay(SETUP_MS);
        throw new Error('setup failed');
      }).catch(() => {
        ws.on('message', raw => {
          received.push(raw.toString());
          if (received.length === 2) sawBothFrames();
        });
        ws.send('listener-attached');
      });
    });

    connect(port, client => {
      client.send('sent-during-setup');
      client.on('message', raw => {
        if (raw.toString() === 'listener-attached') client.send('sent-after-rejection');
      });
    });

    await Promise.race([bothSeen, delay(DELIVERY_TIMEOUT_MS)]);

    expect(received).toEqual(['sent-during-setup', 'sent-after-rejection']);
  });
});
