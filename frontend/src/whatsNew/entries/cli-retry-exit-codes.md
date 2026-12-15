---
title: The termag CLI says when retrying won't help
surface: termag
category: changed
date: 2026-11-24
---
`termag` now exits 7 when a request is refused until someone acts, such as a put into a full space or a file over 5 GiB, and 8 when it's rate-limited. Its last line says `retry: never` or `retry: backoff`, so scripts and agents can stop instead of looping.
