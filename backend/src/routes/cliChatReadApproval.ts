import { Router, urlencoded, type Request } from 'express';
import { asyncHandler } from '../middleware/errors';
import { isSameOriginPost, messagePageHeaders, renderChatReadApproval, renderMessagePage } from '../services/cliAuth';
import { chatGrantWord, type ChatGrant, type CliChatGrants } from '../services/cliChatGrants';
import { cliChatReadEnabled } from '../services/cliChatReadFlag';

export function cliChatReadApprovalRouter(deps: {
  grants: CliChatGrants;
  basePath: string;
  frontendUrl: string;
  edgeIdentityEmail?: (req: Request) => Promise<string | null>;
  describe(grant: ChatGrant): Promise<{ workstreamId: string; project: string; box: string; title: string | null; owner: { name: string; email: string } } | null>;
}): Router {
  const router = Router();
  const origin = new URL(deps.frontendUrl).origin;
  const serve = asyncHandler(async (req, res) => {
    const post = req.method === 'POST';
    const send = (status: number, title: string, text: string) =>
      res.status(status).set(messagePageHeaders).type('html').send(renderMessagePage(title, text));
    if (!req.user) {
      res.status(401).set(messagePageHeaders).type('html').send(renderMessagePage('Sign in to termag',
        'After signing in, reopen the approval link printed by the CLI.', `${deps.basePath}/auth/login`, 'Sign in'));
      return;
    }
    // cli-chat-read-enabled off (the fallback, and while the flag source cannot
    // answer): the approval page refuses as if the feature were not there.
    if (!await cliChatReadEnabled(req.user)) {
      send(404, 'Chat reading is not available', 'Chat read is not enabled for you. Ask for it to be turned on, or run the command again later.');
      return;
    }
    if (post && !isSameOriginPost({ secFetchSite: req.get('sec-fetch-site'), origin: req.get('origin') }, [origin])) {
      send(403, 'Approval refused', 'Open the approval link in Termag.');
      return;
    }
    const email = await deps.edgeIdentityEmail?.(req);
    const id = req.params.id;
    const grant = chatGrantWord.test(id) ? deps.grants.get(id) : undefined;
    const owner = grant && req.user.id === grant.userId
      && (!email || email.toLowerCase() === req.user.googleEmail.toLowerCase());
    if (!grant || !owner) {
      send(404, 'Chat approval unavailable', 'Check that you can open the chat and are signed in as the requesting box’s owner. Run the command again if the link expired.');
      return;
    }
    // approve() fills workstreamId. Reopening the link then means the approval
    // already happened, not that it is unavailable: say so without describing
    // the chat again, and never re-approve from a stale POST.
    if (grant.workstreamId) {
      send(200, 'Chat read already approved', 'This approval link was already used. The requesting box can now read this chat. Run the command again to request a new approval.');
      return;
    }
    const description = await deps.describe(grant);
    if (!description) {
      send(404, 'Chat approval unavailable', 'Check that you can open the chat and are signed in as the requesting box’s owner. Run the command again if the link expired.');
      return;
    }
    if (post) {
      if (req.body?.workstreamId !== description.workstreamId) {
        send(409, 'Chat changed', 'Reopen the approval link to check the selected chat.');
        return;
      }
      if (deps.grants.approve(id, description.workstreamId)) send(200, 'Chat read approved', 'The requesting CLI can now read this chat for five minutes.');
      else send(404, 'Chat approval unavailable', 'Run the command again to request a new approval.');
      return;
    }
    const action = `${deps.basePath}/auth/chat-read/${id}`;
    const href = `${deps.basePath}/p/${grant.projectId}?${new URLSearchParams({ ws: grant.workstream })}`;
    // The sidebar names a chat by its session title; show that (with the
    // workstream name when it has no title) so the right chat is recognized
    // without opening the link. The project's owner appears when it is not the
    // person approving, as a shared project's may be someone else.
    const chat = `${description.project} / ${description.title ?? grant.workstream}`;
    // messagePageHeaders has no form-action, so default-src 'none' would block
    // the form POST. Add it explicitly (same-origin action) without weakening
    // any other directive.
    res.set({ ...messagePageHeaders, 'Content-Security-Policy': `${messagePageHeaders['Content-Security-Policy']}; form-action 'self'` })
      .type('html').send(renderChatReadApproval({ action, href, email: req.user.googleEmail, box: description.box, workstreamId: description.workstreamId, chat, owner: description.owner }));
  });
  router.route('/:id').get(serve).post(urlencoded({ extended: false, limit: '1kb' }), serve);
  return router;
}
