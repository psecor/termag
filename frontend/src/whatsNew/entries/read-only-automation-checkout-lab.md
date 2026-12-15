---
title: Read-only automations work in their checkout
surface: lab
category: fixed
date: 2026-11-26
flag: automations-enabled
---
A read-only automation’s run was told to read and update notes outside its checkout, which its tools refuse. It now reads and searches inside the project checkout, and its run from the automation’s page says what it could not do.
