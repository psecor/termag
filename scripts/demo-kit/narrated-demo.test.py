"""Narrated demo workflow and composer tests."""

from array import array
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
import wave

COMPOSER = Path(__file__).resolve().parents[2] / "deploy/termag-compose-demo"
media_tools = runpy.run_path(str(COMPOSER))["media_tools"]


class NarratedDemoTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("jq"), "jq is unavailable")
    def test_documented_preflight_requires_direct_narration_for_the_actor(self):
        recipe = Path(__file__).with_name("narrated-demo.md").read_text()
        shell = recipe.split("```sh\n", 1)[1].split("```", 1)[0]
        snippets = [block.split("```", 1)[0] for block in recipe.split("```sh\n")[1:]]
        narrators = {
            command: next(snippet for snippet in snippets if command in snippet)
            for command in ("termag_demo_voice narrate", "espeak-ng")
        }
        cases = [
            ('{"eligible":true,"direct":true}', 0, True, None),
            ('{"eligible":false}', 0, False, 'demo_voice_disabled_for_this_job'),
            ('{"eligible":true,"direct":true}', 0, True, "current-actor"),
            ('{"eligible":true,"direct":false}', 0, False, "current-actor"),
            ('{"eligible":false,"direct":true}', 0, False, "current-actor"),
            ('{"eligible":true}', 0, False, "current-actor"),
            ('{"eligible":false,"language":"es","source":null}', 0, False, "current-actor"),
            ('{"eligible":true,"direct":"true"}', 0, False, "current-actor"),
            ('{"eligible":true,"direct":true', 0, False, "current-actor"),
            ('{"eligible":true,"direct":true}\n{}', 0, False, "current-actor"),
            ('{"eligible":true,"direct":true}', 1, False, "current-actor"),
        ]
        with tempfile.TemporaryDirectory(prefix="termag-demo-test.") as root:
            cli = Path(root) / "termag"
            cli.write_text('''#!/bin/sh
case "$*" in
  'demo-voice eligibility --json'"$TEST_LANGUAGE_ARGS")
    printf '%s\\n' 'Eligibility invoked' >&2
    printf '%s' "$TEST_RESPONSE"; exit "$TEST_STATUS" ;;
  "demo-voice narrate --direct --text-file $work/first.txt --output $work/first.wav$TEST_LANGUAGE_ARGS")
    test "$TERMAG_DEMO_VOICE_CONTEXT" = "$TEST_ACTOR" || exit 1
    printf '%s\\n' 'Narration invoked' ;;
  *) exit 2 ;;
esac
''')
            cli.chmod(0o700)
            stock = Path(root) / "espeak-ng"
            stock.write_text('#!/bin/sh\ntest "$2" = "$TEST_STOCK_VOICE" || exit 2\nprintf "%s\\n" "Narration invoked"\n')
            stock.chmod(0o700)
            for command, snippet in narrators.items():
                for language in (None, "en", "es", "fr", "ru"):
                    for response, status, eligible, actor in cases:
                        with self.subTest(command=command, response=response, status=status, actor=actor, language=language):
                            env = dict(os.environ, PATH=root + os.pathsep + os.environ["PATH"],
                                       TEST_RESPONSE=response, TEST_STATUS=str(status), work=root,
                                       TEST_ACTOR=actor or "", TEST_STOCK_VOICE=language or "en-us",
                                       TEST_LANGUAGE_ARGS=f" --language {language}" if language else "")
                            if actor is None:
                                env.pop("TERMAG_DEMO_VOICE_CONTEXT", None)
                            else:
                                env["TERMAG_DEMO_VOICE_CONTEXT"] = actor
                            setup = shell.replace("demo_language=''", f"demo_language={language}") if language else shell
                            result = subprocess.run(["sh", "-c", setup + snippet], env=env, text=True,
                                                    capture_output=True)
                            self.assertIn("Eligibility invoked", result.stderr)
                            self.assertEqual(result.stdout.splitlines(), ["Narration invoked"] if eligible else [])
                            self.assertEqual(result.returncode == 0, eligible)

    def test_verify_the_local_file_selected_for_attachment(self):
        with tempfile.TemporaryDirectory(prefix="termag-demo-test.") as root:
            work = Path(root)
            tools = media_tools(work)

            def make_video(name, audio=None):
                inputs = ["-f", "lavfi", "-i", "color=red:s=64x64:d=0.4"]
                if audio:
                    inputs.extend(["-f", "lavfi", "-i", audio, "-c:a", "aac"])
                subprocess.run(
                    tools("ffmpeg") + ["-v", "error", *inputs, "-c:v", "libx264", name],
                    cwd=work, check=True,
                )

            make_video("recording.mp4")
            make_video("silent.mp4", "anullsrc=r=48000:d=0.4")
            make_video("reviewed.mp4", "sine=frequency=440:duration=0.4")
            (work / "broken.mp4").write_text("not a video")
            for name, failure in (
                ("recording.mp4", "both video and audio tracks"),
                ("silent.mp4", "silent audio track"),
                ("broken.mp4", "both video and audio tracks"),
                ("reviewed.mp4", None),
            ):
                with self.subTest(name=name):
                    result = subprocess.run([str(COMPOSER), "--verify", str(work / name)],
                                            capture_output=True, text=True)
                    if failure:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(failure, result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn("Review playback", result.stdout)

    def test_fractional_cue_preserves_frame_on_coarse_timebase(self):
        with tempfile.TemporaryDirectory(prefix="termag-demo-test.") as root:
            work = Path(root)
            tools = media_tools(work)

            def ffmpeg(*args):
                return subprocess.check_output(
                    tools("ffmpeg") + ["-v", "error", "-y", *args], cwd=work,
                )

            ffmpeg("-f", "lavfi", "-i", "color=red:s=320x200:r=1:d=1",
                   "-f", "lavfi", "-i", "color=blue:s=320x200:r=1:d=1",
                   "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
                   "-r", "1", "-c:v", "mpeg4", "clip.avi")
            ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "voice.wav")
            manifest = work / "scenes.json"
            manifest.write_text(json.dumps([
                {"video": "clip.avi", "audio": "voice.wav", "start": 0.2},
            ]))
            subprocess.run([str(COMPOSER), str(manifest)], check=True)
            for second, channel in (("0", 0), ("0.72", 0), ("0.88", 2)):
                pixel = ffmpeg("-ss", second, "-i", "demo.mp4", "-frames:v", "1",
                               "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
                self.assertEqual(len(pixel), 3)
                self.assertGreater(pixel[channel], 200, f"unexpected color at {second}s")

    def test_cue_inside_final_frame_freezes_the_visible_frame(self):
        with tempfile.TemporaryDirectory(prefix="termag-demo-test.") as root:
            work = Path(root)
            tools = media_tools(work)

            def ffmpeg(*args):
                return subprocess.check_output(
                    tools("ffmpeg") + ["-v", "error", "-y", *args], cwd=work,
                )

            ffmpeg("-f", "lavfi", "-i", "color=red:s=320x200:d=1.16",
                   "-f", "lavfi", "-i", "color=blue:s=320x200:d=0.04",
                   "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
                   "-c:v", "libvpx-vp9", "clip.webm")
            ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "voice.wav")
            manifest = work / "scenes.json"
            scene = {"video": "clip.webm", "audio": "voice.wav", "start": 1.18}
            manifest.write_text(json.dumps([scene]))
            subprocess.run([str(COMPOSER), str(manifest)], check=True)
            for second in ("0", "0.6"):
                pixel = ffmpeg("-ss", second, "-i", "demo.mp4", "-frames:v", "1",
                               "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
                self.assertEqual(len(pixel), 3)
                self.assertGreater(pixel[2], 200)

            scene["start"] = 1.2
            manifest.write_text(json.dumps([scene]))
            before = (work / "demo.mp4").read_bytes()
            failed = subprocess.run([str(COMPOSER), str(manifest)], capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("Scene 1: start must be within the video.", failed.stderr)
            self.assertEqual((work / "demo.mp4").read_bytes(), before)

    def test_cue_uses_playback_time_when_video_starts_after_audio(self):
        with tempfile.TemporaryDirectory(prefix="termag-demo-test.") as root:
            work = Path(root)
            tools = media_tools(work)

            def ffmpeg(*args):
                return subprocess.check_output(
                    tools("ffmpeg") + ["-v", "error", "-y", *args], cwd=work,
                )

            ffmpeg("-f", "lavfi", "-i", "color=red:s=320x200:d=1",
                   "-f", "lavfi", "-i", "color=blue:s=320x200:d=1",
                   "-f", "lavfi", "-i", "anullsrc=r=48000:d=3",
                   "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0,setpts=PTS+1/TB[v]",
                   "-map", "[v]", "-map", "2:a", "-c:v", "libvpx-vp9", "clip.mkv")
            ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "voice.wav")
            manifest = work / "scenes.json"
            manifest.write_text(json.dumps([
                {"video": "clip.mkv", "audio": "voice.wav", "start": 1.5},
            ]))
            subprocess.run([str(COMPOSER), str(manifest)], check=True)
            for second, channel in (("0", 0), ("0.6", 2)):
                pixel = ffmpeg("-ss", second, "-i", "demo.mp4", "-frames:v", "1",
                               "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
                self.assertEqual(len(pixel), 3)
                self.assertGreater(pixel[channel], 200, f"unexpected color at {second}s")

    def test_long_narration_survives_and_short_narration_leaves_video_running(self):
        with tempfile.TemporaryDirectory(prefix="termag-demo-test.") as root:
            work = Path(root)
            tools = media_tools(work)

            def ffmpeg(*args):
                return subprocess.check_output(
                    tools("ffmpeg") + ["-v", "error", "-y", *args], cwd=work,
                )

            for color, video_length, audio_length in [
                ("red", 1.2, 2.4), ("blue", 2.0, 0.6),
            ]:
                ffmpeg("-f", "lavfi", "-i", f"color={color}:s=320x200:d={video_length}",
                       "-c:v", "libvpx-vp9", f"{color}.webm")
                ffmpeg("-f", "lavfi", "-i", f"sine=frequency=440:duration={audio_length}",
                       "-af", "volume=7.9", f"{color}.wav")
            (work / "scenes.json").write_text(json.dumps([
                {"video": "red.webm", "audio": "red.wav", "start": 0.2},
                {"video": "blue.webm", "audio": "blue.wav"},
            ]))
            subprocess.run([str(COMPOSER), str(work / "scenes.json")], check=True)
            ffmpeg("-i", "demo.mp4", "-map", "0:a:0", "decoded.wav")
            with wave.open(str(work / "decoded.wav")) as audio:
                self.assertAlmostEqual(audio.getnframes() / audio.getframerate(), 4.68, delta=0.04)

                def peak(second):
                    audio.setpos(round(second * audio.getframerate()))
                    return max(map(abs, array("h", audio.readframes(960))))

                self.assertLess(peak(2.35), 0.85 * 32768)  # Headroom after AAC decoding.
                self.assertGreater(peak(2.35), 1000)  # Late syllable in the longer line.
                self.assertLess(peak(2.55), 20)       # Tail silence before scene two.
                self.assertGreater(peak(2.7), 1000)   # Scene two starts with fresh audio.
                self.assertLess(peak(3.5), 20)        # Short line ends before video.
            for second, channel in [("2.35", 0), ("2.72", 2), ("4.56", 2)]:
                pixel = ffmpeg("-ss", second, "-i", "demo.mp4", "-frames:v", "1",
                               "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")
                self.assertGreater(pixel[channel], 200)
            # A failed retry must leave the verified output available.
            (work / "scenes.json").write_text('[{"video":"red.webm","audio":"missing.wav"}]')
            failed = subprocess.run([str(COMPOSER), str(work / "scenes.json")], capture_output=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertTrue((work / "demo.mp4").is_file())


if __name__ == "__main__":
    unittest.main()
