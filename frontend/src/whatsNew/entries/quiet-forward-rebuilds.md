---
title: Quieter forwards while a dev server rebuilds
surface: termag
category: changed
date: 2026-11-23
flag: laptop-cli-go-enabled
---
When a forwarded port closes for a hot reload, `termag forward` prints one line as it goes quiet and one when it's back, not a warning every 30 s.
