---
title: Port forwarding works on current boxes
surface: termag
category: fixed
date: 2026-11-27
---
Port forwarding and `make dev-termag` work again on a current box — no update needed; the fix is in the orchestrator. They used to fail with "the agent predates port forwarding": the orchestrator read only the first 128 of a hello's capabilities, and these sat past it.
