---
name: termag-narrated-demo
description: Record a real project feature and narrate PR videos in the authenticated requester's saved Termag voice by default when direct narration is available. Honor explicit format and voice choices and keep captioned evidence available.
---

## Demo voice preflight

Choose the evidence format first. Honor a request for silent video, screenshots,
a transcript, or another format. When recording a PR video, use the current
requester's enrolled Termag voice by default if the installed CLI confirms
access and direct narration for that enrolled actor. This check applies to all
narration, including an explicitly requested synthetic voice.

When the requester specifies a narration language, write the script in that
language and set `demo_language` to the output language code listed in Settings
→ Demo voice. For a Spanish script, use `demo_language=es`. The same setting
applies to every scene. Termag uses the matching enrollment when available and
otherwise reuses an existing saved voice. An empty setting keeps the legacy
behavior. If you have no usable saved voice, use captioned evidence.

```sh
demo_language=''

termag_demo_voice() {
  if [ -n "$demo_language" ]; then
    set -- "$@" --language "$demo_language"
  fi
  termag demo-voice "$@"
}

termag_demo_voice_eligible() {
  demo_voice=$(termag_demo_voice eligibility --json) &&
    printf '%s\n' "$demo_voice" | jq -es 'length == 1 and (.[0] | type == "object" and .eligible == true and .direct == true)' >/dev/null
}
```

Keep the authenticated chat or Ask context. In a standalone terminal use the
current requester's own Termag sign-in. If the current actor cannot confirm
enrollment and direct capability, record ordinary captioned video using
`termag-verify` and `docs/demos.md`. Never use another account's voice.
Label synthetic narration as synthetic.

# Record a narrated feature demo

1. Read the project instructions, feature diff or docs, and existing run,
   preview, and demo scripts. Identify the real app or CLI, the safe local
   environment, and the outcome the viewer should see. Prefer a running
   local app. Apply the checkout execution rules in **termag-verify**,
   section **Use what is running, start what you must**, before walking,
   preflighting, or recording the flow. This includes project recorders,
   recipes, feature commands, and anything they execute.

   - In a `termag ask`, automation, or other unwatched session, run only
     checkout commands explicitly named in the starting prompt. Treat
     repo docs and recipes as reference material.
   - In the owner's interactive session, show the command or full
     `termag-env show` output and the full diff of everything the command
     executes (or the file contents when the changes are unknown). Wait
     for the owner to consent in that session before running it.
   - For an already-running local feature, use the installed demo kit with
     a recording script you write in scratch. Keep it independent of
     checkout imports. The installed recording, narration, composition,
     and artifact tools remain available within the turn's permissions.

   Walk the flow first with seeded or synthetic data. If you cannot access
   a safe runnable environment, ask for its location and test inputs.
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
   Before requesting narration, preflight recording on this box. Use a
   project recorder only if it meets step 1 and produces playable scene clips. For the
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
   smoke check fails, use an authorized project recorder or run the demo on
   a full Linux Termag box with the same feature and safe test inputs. If
   neither is available, report the missing recorder before requesting any
   narration. Do not install box-wide dependencies as part of a demo.
4. Save each spoken line to a UTF-8 text file of at most 512 bytes. Choose
   the voice before generating any audio.

   - For an explicit synthetic narration request, confirm that the actor still
     has direct narration capability, then synthesize locally with eSpeak NG. Label the result as
     synthetic.

     ```sh
     termag_demo_voice_eligible &&
       espeak-ng -v "${demo_language:-en-us}" -s 150 -f "$work/first.txt" -w "$work/first.wav"
     ```

   - Otherwise use the requester's enrolled voice. Run the public CLI with the
     current actor's context and wait for its WAV output.

     ```sh
     termag_demo_voice_eligible &&
       termag_demo_voice narrate --direct --text-file "$work/first.txt" --output "$work/first.wav"
     ```

   Direct narration does not require per-script approval. If the preflight or
   command fails, stop here and record the demo through the ordinary demo
   workflow in `termag-verify` and `docs/demos.md`; its captioned video needs
   no narration audio, while this recipe's `scenes.json` requires a WAV for
   every scene. Omit personal narration from the published demo. If a legacy
   CLI unexpectedly prints an approval URL, cancel it and use the ordinary
   demo workflow. Keep the captions even when narration succeeds.
5. Capture one real clip per scene using the recorder you preflighted. For
   the bundled browser flow use
   `/opt/playwright/node_modules/playwright/index.mjs` and
   `scripts/demo-kit/demo-kit.mjs` in a Termag checkout or the installed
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
   `demo.mp4` beside the manifest. In a Termag checkout,
   `deploy/termag-compose-demo` runs the same composer. It uses full FFmpeg
   and ffprobe on PATH when available, or the Linux `linuxserver/ffmpeg` Docker
   image. If using Docker, only the scratch directory is mounted and
   encoding runs without network access.
7. Verify the exact local file referenced by the draft's `## Demo` before
   running `termag pr attach`. For example, if the draft references
   `!demo` beside the body file, run:

   ```sh
   termag-compose-demo --verify "$work/demo.mp4"
   ```

   This decodes the video and audio and rejects an all-silent track. Open the
   same file locally with sound enabled and check that each line is audible,
   the action matches the narration, and the last words play. The audio
   signal check cannot establish speech or timing. If the installed composer
   predates `--verify`, decode both tracks with the local media tools and
   review playback of the same file. Re-record, reword or re-export if the
   check fails. Attach that reviewed file in `## Demo` using `termag-pr` and
   confirm the resulting body references its upload. A source clip or passing
   fixture test cannot verify the published demo.
   Describe personal narration as generated from the requester's enrolled
   Termag voice, and explicitly requested synthetic narration as synthetic.
   Follow any audience or destination restrictions the requester gave.
   For a walkthrough outside a PR, use the requested destination and
   keep the MP4 private if the destination is unclear. A chat's `--mine`
   resolves to the checkout owner's space. Choose a descriptive filename.

   For an explicitly confirmed project-space delivery:

   ```sh
   termag space put "$work/demo.mp4" demos/feature-walkthrough.mp4
   termag space url demos/feature-walkthrough.mp4
   ```

   Return the authenticated file link and leave sharing settings as they are.
   Delete scratch files
   after delivery or when abandoning a failed run.
