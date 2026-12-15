---
title: A claude or pi typed in a Fireworks workstream stays on it
surface: termag
category: fixed
date: 2026-12-03
---
Typing `claude` or `pi` in any of a Fireworks workstream's panes, its ctrl pane and terminal tabs included, started it on the default backend. It now runs on the workstream's Fireworks model. A pane already open needs a new shell (`exec zsh`), after termag next starts the agent.
