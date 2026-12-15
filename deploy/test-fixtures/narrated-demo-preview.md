---
name: termag-narrated-demo
description: Record a real project feature and return a narrated MP4 in the signed-in engineer's enrolled voice. Use when asked to make a narrated feature demo, an audio walkthrough, or a demo video with voiceover on a Linux Termag box.
---

# Record a narrated feature demo

1. Read the project instructions, feature diff or docs, and existing run,
   preview, and demo scripts. Identify the real app or CLI, the safe local
   environment, and the outcome the viewer should see. Walk the flow first
   with seeded or synthetic data. If you cannot access a safe runnable
   environment, ask for its location and test inputs.
2. Plan two to five short scenes around observable actions and results.
   For each scene write one or two natural sentences naming the control,
   command or result the viewer will see. Say what actually happens and
   why it matters. Avoid claims the run cannot demonstrate. Keep the
   complete demo near a minute or less.
3. Create a scratch directory outside the checkout with
   `umask 077; mktemp -d /tmp/termag-demo.XXXXXXXX`. Keep scripts, narration
   and recordings there. Use a clean browser context or a seeded terminal
   session. Keep login screens, private data, credentials, real user data,
   microphone recordings and traces out of the capture and logs.
   Before requesting narration, preflight recording on this box. Prefer an
   existing project recorder that produces playable scene clips. For the
   bundled demo kit, run this smoke check from the scratch directory:

   ```sh
   PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright node --input-type=module - <<'JS'
   import { chromium } from '/opt/playwright/node_modules/playwright/index.mjs';
   import { homedir } from 'node:os';
   const { startDemo } = await import(`${homedir()}/.local/share/termag/demo-kit.mjs`);
   const browser = await chromium.launch();
   try {
     const demo = await startDemo(browser, { dir: process.cwd() });
     await demo.page.setContent('<p>Recorder preflight</p>');
     await demo.hold(100);
     await demo.finish('preflight.webm');
   } finally {
     await browser.close();
   }
   JS
   ```

   Minimal Linux images omit the bundled Playwright and Chromium. If the
   smoke check fails, use the project's working recorder or run the demo on
   a full Linux Termag box with the same feature and safe test inputs. If
   neither is available, report the missing recorder before requesting any
   narration. Do not install box-wide dependencies as part of a demo.
4. Save each spoken line to a UTF-8 text file. Synthesize the first scene
   before recording, then synthesize each subsequent scene once its script
   is ready:

   ```sh
   termag demo-voice narrate --text-file "$work/first.txt" --output "$work/first.wav"
   ```

   If enrollment is required, send the person to **Termag Settings → Chat →
   Demo voice** (the **Demo voice** section in classic Settings). Have them
   record and review the guided reading, choose **Enroll my voice**, then
   use **Generate synthesized preview** and retry. If the command is
   missing or the service is unavailable, report that dependency. Stop
   on synthesis failure and keep the user's voice selection.
5. Capture one real clip per scene using the recorder you preflighted. For
   the bundled browser flow use
   `/opt/playwright/node_modules/playwright/index.mjs` and the installed
   `~/.local/share/termag/demo-kit.mjs`. Launch with
   `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`. Use stable role locators,
   and the kit's captions or highlights to identify the action. For a CLI
   walkthrough, use the kit with a local terminal view of sanitized output
   from the actual commands. Read the project's existing demo recipes first.

   ```js
   const demo = await startDemo(browser, { dir: work });
   await demo.page.goto(localFeatureUrl);
   // Set up the scene, then caption and perform its real action.
   await demo.caption('Apply the filter');
   await demo.page.getByRole('button', { name: 'Apply' }).click();
   // Assert the visible result, then hold it briefly before closing.
   await demo.hold(900);
   await demo.finish('first.webm');
   ```

   Start each narration line at the first meaningful frame of its scene.
   Use one scene per narration cue. Review the clip and set `start` in
   seconds to skip setup or blank frames before that cue. Leave the result
   on screen at the end so it can be held if the narration runs long.
6. In the scratch directory, write `scenes.json` in playback order:

   ```json
   [
     {"video":"first.webm","audio":"first.wav","start":0.8},
     {"video":"second.webm","audio":"second.wav"}
   ]
   ```

   Run `termag-compose-demo "$work/scenes.json"`. It writes
   `demo.mp4` beside the manifest. It uses full FFmpeg and ffprobe on PATH
   when available, or the documented Linux `linuxserver/ffmpeg` Docker
   image. If using Docker, only the scratch directory is mounted and
   encoding runs without network access.
7. Open the MP4 locally. Check both streams, the first frame of each
   scene, the action and result, and the last words of every line.
   Re-record or reword a scene if timing or pronunciation is off. Share
   only the reviewed MP4. Use the project space if everyone with access to
   it may see the feature and hear the narration. Otherwise use the
   signed-in user's My files (`--mine`), which they can set up in
   **Settings → My files**. Honor a destination the person explicitly
   authorized. Choose a descriptive, unique filename.

   ```sh
   termag space put "$work/demo.mp4" demos/feature-walkthrough.mp4
   termag space url demos/feature-walkthrough.mp4
   ```

   Add `--mine` to both commands for My files. Return the authenticated
   file link and leave sharing settings as they are. Delete scratch files
   after delivery or when abandoning a failed run.
