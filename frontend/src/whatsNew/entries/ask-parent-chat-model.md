---
title: Asks from GPT-model chats start on their GPT model
surface: termag
category: changed
date: 2026-11-20
flag: chat-codex-enabled
---
A new ask from a chat on a GPT model starts on that model, even when queued while a box starts. If the box can't run it, the ask starts on the project's or box's default and says why; a follow-up keeps the thread's model, and --model still picks explicitly.
