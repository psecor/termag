---
title: Queued asks check the chat's GPT model when they start
surface: termag
category: fixed
date: 2026-11-24
flag: chat-codex-enabled
---
A queued ask could start on its box's default without saying the chat's GPT model was not applied. It now checks when it starts, and if the box can't run that model, runs on the project's or box's default and says why.
