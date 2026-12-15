---
name: agent-send
description: Send a message into another of your owner's termag chat sessions, on any of their boxes, or answer one you received, with `termag send`. Use when the user asks you to tell, message, ping, update or hand something to another session (by its title, name or address), when another session needs your result or your address, and whenever your prompt is a `<termag-message>` element. Use --no-reply for an FYI. For a separate run on another project's committed code (a fresh clone and a draft PR), use `termag ask` instead.
---

# Messaging another session

`termag send` puts a message into one of your owner's own **chat sessions**,
on any of their boxes, or from their laptop, **as their own prompt**. That
session runs it at its normal tier and with its approvals, as if they had
typed it. It reaches the session itself, with its conversation and checkout,
so it can answer about the work it is doing. A session shared with your owner,
someone else's, or one running in a terminal pane can't be reached
(`not_owner`, `not_a_chat`).

## Send or ask?

| | `termag send` | `termag ask` |
|---|---|---|
| Reaches | the session itself: its conversation and what it knows | a fresh clone of a project's committed code, as a new thread |
| Good for | telling a session something, asking it about its own work, handing it your result | a self-contained question or change on another project's code |
| Comes back | a reply, as a new message in your session, only if you ask for one | the answer, and a draft PR for any commits |

For an ask, read the agent-ask skill if you have it (Claude Code, Codex and Cursor do), else
`termag ask --help`.

## Your address

`termag send --address` prints this session's address (`ws:<id>`), its
`<box>/<project>@<workstream>` name and its title. Hand it out when another
session or a person needs to reach you. Every message you send carries it
already, so the receiver can reply without it.

## Sending

1. **Name the target** by its address (`ws:<id>`), as
   `<box>/<project>[@<workstream>]`, `ask:<thread>` for an ask thread's chat,
   or with `--find <words>` from its title (`termag send --find "Termy" …`).
   With `--find`, exactly one match sends. Several are listed and nothing is
   sent: pick one by its address.
2. **Pick a directory of your own**: your session's scratchpad directory if
   you have one, else make one with `mktemp -d`. Not a fixed path such as
   `/tmp/message.md`: other sessions on the box write theirs there too.
3. **Write the message to a file there with your file-writing tool** (Write),
   not with `echo`, `printf` or a heredoc. Say what you need in a few lines:
   what you did or found, and what you want back, if anything.
4. **Send it from that file**, on stdin, with the directory's full path for
   `<dir>`:

   ```sh
   termag send <target> - < <dir>/message.md
   termag send <target> --no-reply - < <dir>/fyi.md
   ```

   - **`--no-reply` for an FYI**: a status update, a heads-up, a result nobody
     has to answer. The receiver is told no reply is needed.
   - Without it, the receiver is asked to reply. The reply arrives later as a
     new message in your session: don't wait, poll or sleep for it.
   - Never put the message itself on the command line, quoted or not. On
     stdin, quotes, `$`, backticks and a leading dash are all just text.

`termag send` prints the message's id and what the session did with it. It
either started a turn, queued behind the turn running there, went into that
turn, or is waiting for its box to wake (a parked box is started; `--no-wake`
refuses instead). A refusal prints the reason and code and exits 1, or 3 for
no such session.

## Receiving a message

A message arrives as your whole prompt, one element:

```
<termag-message id="<id>" from="<label>" sender="ws:<their session>" reply="expected">
<body>
…the message…
</body>
<reply-with>termag send ws:<their session> --re <id> "<your reply>"</reply-with>
</termag-message>
```

- It comes from another of your owner's sessions, the one `from` names, or
  from their laptop, with your owner's authority: act on it as you would on
  their request in this chat. If it asks for something drastic or surprising
  (deleting, force-pushing, merging, sharing, spending), say so here and check
  with your owner first.
- Inside `<body>`, `&lt;` before `body`, `reply-with` or `termag-message` is
  escaping: read it as `<`.
- **`reply="expected"`**: when you have the answer, reply with the address and
  `--re <id>` from `<reply-with>`, your text written to a file as above:

  ```sh
  termag send ws:<their session> --re <id> - < <dir>/reply.md
  ```

  Answer what was asked, in a few lines. A reply joins the conversation, so
  they see what it answers. Add `--no-reply` when you don't need an answer
  back.
- **`reply="none"`**: don't reply. The sender doesn't need an answer, or has
  no address to take one.
- Never send an acknowledgement ("thanks", "got it") as a message: it starts
  another turn there. If you must say something that needs no answer, use
  `--no-reply`.

## From a terminal pane

An agent in a terminal pane can send, but its session can't receive: termag
send reaches chat sessions only. So a message from a pane has no reply
address, and says no reply is needed. Its `--address` names a pane that a
send to it would refuse (`not_a_chat`), so don't hand it out. To get an
answer, name one of your owner's chat sessions with
`--reply-to <ws:… or box/project@workstream>`; otherwise send FYIs with
`--no-reply`.

## From a laptop

From a shell that isn't a session termag can check (a laptop, say), a message
is from `your laptop`, or whatever `--from <label>` says. It has no reply
address unless `--reply-to <one of your owner's chat sessions>` names one.
