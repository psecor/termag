---
title: A faster termag CLI on your Mac
surface: termag
category: changed
date: 2026-11-16
flag: laptop-cli-go-enabled
---
`termag update` gives a laptop the prebuilt Go CLI, which starts in milliseconds and hands the rest to Node. With no Go build of your commit, you get main's newest; on your own branch, Node runs your changes. To stay on Node, `touch ~/.config/termag/cli-go.skip`, then update.
---
