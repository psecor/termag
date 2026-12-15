---
title: Starting two same-named sessions keeps one checkout
surface: termag
category: fixed
date: 2026-11-27
---
When two New session starts raced for the same name, one could delete the other's checkout and branch, leaving its panes in a folder that no longer existed. The losing start now leaves the winner's worktree alone.
