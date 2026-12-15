---
title: doctor --connect tests a real connection
surface: termag
category: new
date: 2026-11-20
---
`termag doctor --connect` runs one command over the real path to a box — the SSM proxy, the AWS profile, your key — so its ok means ssh works. A registered key that differs from the one ssh offers fails with the fix, not a pass.
