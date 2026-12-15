import io
import unittest
from unittest.mock import Mock, patch
import wave

import numpy as np
from safetensors.torch import load, save
import torch

from qwen_model import (
    MAX_CODEC_STEPS, GUIDED_AUDITION_REFERENCE_STEPS,
    PREVIEW_CODEC_STEPS, PREVIEW_ICL_REFERENCE_STEPS, SAMPLES_PER_CODEC_STEP, QwenModel,
)
from service import PreviewIncomplete, SceneTooLong


class QwenOutputTest(unittest.TestCase):
    def setUp(self):
        self.adapter = QwenModel.__new__(QwenModel)
        self.adapter.model = Mock()
        self.prompt = save({"speaker": torch.zeros(2), "codes": torch.zeros((1, 16))})

    def synthesize(self, samples):
        self.adapter.model.generate_voice_clone.return_value = ([samples], 24_000)
        return self.adapter.synthesize("Fixture scene", "Fixture reference", self.prompt)

    def test_minute_enrollment_keeps_reference_codes_and_replaces_speaker(self):
        codes = torch.ones((24, 16), dtype=torch.long)
        reference = self.adapter.model.create_voice_clone_prompt
        reference.return_value = [Mock(ref_code=codes, ref_spk_embedding=torch.zeros(1024))]
        extract = self.adapter.model.model.extract_speaker_embedding
        extract.side_effect = lambda *, audio, sr: torch.full((1024,), float(audio.mean()))
        ref = b"\x00\x10"
        first = load(self.adapter.enroll_minute(ref, 16_000, "Exact text", ref * 6, 24_000))
        second = load(self.adapter.enroll_minute(ref, 16_000, "Exact text", ref * 5 + b"\x00\x20", 24_000))
        self.assertFalse(torch.equal(first["speaker"], second["speaker"]))
        self.assertTrue(torch.equal(first["codes"], codes))
        self.assertTrue(torch.equal(second["codes"], codes))
        for call in reference.call_args_list:
            audio, rate = call.kwargs["ref_audio"]
            np.testing.assert_array_equal(audio, [0.125])
            self.assertEqual(rate, 16_000)
            self.assertEqual(call.kwargs["ref_text"], "Exact text")
            self.assertFalse(call.kwargs["x_vector_only_mode"])
        self.assertEqual(extract.call_args.kwargs["sr"], 24_000)
        np.testing.assert_array_equal(extract.call_args.kwargs["audio"], [0.125] * 5 + [0.25])

    def test_technical_enrollment_pools_every_pcm_frame_with_only_opening_codes(self):
        codes = torch.ones((50, 16), dtype=torch.long)
        reference = self.adapter.model.create_voice_clone_prompt
        reference.return_value = [Mock(ref_code=codes, ref_spk_embedding=torch.full((1024,), 0.125))]
        extract = self.adapter.model.model.extract_speaker_embedding
        extract.side_effect = lambda *, audio, sr: torch.full((1024,), float(audio.mean()))
        frame = b"\x00\x10"
        changed_frame = b"\x00\x20"
        rate = 24_000
        opening = frame * (4 * rate)
        recording = frame * (41 * rate)
        changed = (frame * (40 * rate)) + (changed_frame * rate)
        progress = Mock()
        with patch("qwen_model.checkpoint", progress):
            before = load(self.adapter.enroll_technical(opening, rate, "Exact opening", [recording] * 6))
            after = load(self.adapter.enroll_technical(opening, rate, "Exact opening", [recording] * 5 + [changed]))
        self.assertTrue(torch.equal(before["codes"], after["codes"]))
        self.assertTrue(torch.equal(after["codes"], codes))
        torch.testing.assert_close(before["speaker"], torch.full((1024,), 0.125))
        torch.testing.assert_close(after["speaker"], torch.full((1024,), 0.125 + 0.125 / 250))
        self.assertEqual(extract.call_count, 36)
        self.assertEqual(progress.call_count, 36)
        self.assertTrue(all(len(call.kwargs["audio"]) <= 20 * rate for call in extract.call_args_list))
        for call in reference.call_args_list:
            self.assertEqual(call.kwargs["ref_text"], "Exact opening")
            audio, ref_rate = call.kwargs["ref_audio"]
            self.assertEqual(ref_rate, rate)
            np.testing.assert_array_equal(audio, np.full(4 * rate, 0.125))

    def test_minute_enrollment_rejects_oversize_reference_and_invalid_embedding(self):
        prompt = Mock(ref_spk_embedding=torch.zeros(1024))
        self.adapter.model.create_voice_clone_prompt.return_value = [prompt]
        extract = self.adapter.model.model.extract_speaker_embedding

        def enroll():
            return self.adapter.enroll_minute(b"\x00\x10", 24_000, "Reference", b"\x00\x10", 24_000)

        prompt.ref_code = torch.zeros((GUIDED_AUDITION_REFERENCE_STEPS + 1, 16))
        with self.assertRaises(PreviewIncomplete):
            enroll()
        extract.assert_not_called()
        prompt.ref_code = torch.zeros((GUIDED_AUDITION_REFERENCE_STEPS, 16))
        for invalid in (torch.zeros(1), torch.zeros(1024, dtype=torch.float64), torch.full((1024,), float("nan"))):
            extract.return_value = invalid
            with self.assertRaises(PreviewIncomplete):
                enroll()

    def test_talk_at_frame_limit_returns_no_pcm(self):
        samples = np.ones((MAX_CODEC_STEPS - 1) * SAMPLES_PER_CODEC_STEP, dtype=np.float32)
        with self.assertRaises(SceneTooLong):
            self.synthesize(samples)

    def mock_preview(self, outcomes):
        generate = self.adapter.model.generate_voice_clone
        talker = self.adapter.model.model.talker
        outcomes = iter(outcomes)

        def output(**options):
            samples, steps, ended = next(outcomes)
            tokens = torch.zeros((1, steps), dtype=torch.long)
            if ended:
                tokens[0, -1] = 99
            original.return_value = Mock(sequences=tokens)
            talker.generate(max_new_tokens=options["max_new_tokens"], eos_token_id=99)
            return [samples], 24_000

        original = talker.generate
        generate.side_effect = output
        return generate

    def test_preview_rejects_cutoff_even_when_decoded_length_is_below_old_limit(self):
        short = np.full(60_000, 0.1, dtype=np.float32)
        complete = np.full((PREVIEW_CODEC_STEPS - 1) * SAMPLES_PER_CODEC_STEP, 0.1, dtype=np.float32)
        generate = self.mock_preview([(short, PREVIEW_CODEC_STEPS, False), (complete, PREVIEW_CODEC_STEPS, True)])
        with self.assertLogs("qwen_model") as log, patch("qwen_model.report") as progress:
            result = self.adapter.preview("Fixed sentence", "Reference", self.prompt, "abcd", temperature=1.2)
        self.assertEqual([call.args[0] for call in progress.call_args_list],
                         ["generating", "rendering", "retrying", "rendering"])
        self.assertIn("stop=frame_limit", log.output[1])
        self.assertIn("stop=eos", log.output[3])
        with wave.open(io.BytesIO(result), "rb") as wav:
            self.assertEqual(wav.getnframes(), len(complete))
        first, retry = [call.kwargs for call in generate.call_args_list]
        speaker, reference = [attempt["voice_clone_prompt"][0] for attempt in (first, retry)]
        self.assertTrue(speaker.x_vector_only_mode)
        self.assertTrue(reference.icl_mode)
        self.assertIs(speaker.ref_spk_embedding, reference.ref_spk_embedding)
        for attempt in (first, retry):
            self.assertEqual(attempt["max_new_tokens"], PREVIEW_CODEC_STEPS)
            self.assertEqual(attempt["language"], "English")
            self.assertTrue(attempt["non_streaming_mode"])
            self.assertTrue(attempt["do_sample"])
        self.assertEqual(first["temperature"], 1.2)
        self.assertEqual(retry["temperature"], 1.2)

    def test_long_reference_retries_without_long_icl_prefix(self):
        prompt = save({"speaker": torch.zeros(2), "codes": torch.zeros((PREVIEW_ICL_REFERENCE_STEPS + 1, 16))})
        audible = np.full(60_000, 0.1, dtype=np.float32)
        generate = self.mock_preview([(audible, PREVIEW_CODEC_STEPS, False), (audible, 33, True)])
        self.adapter.preview("Fixed sentence", "Long reference", prompt, "abcd")
        self.assertEqual([call.kwargs["temperature"] for call in generate.call_args_list], [0.75, 0.75])
        self.assertTrue(all(call.kwargs["voice_clone_prompt"][0].x_vector_only_mode for call in generate.call_args_list))

    def test_guided_sample_and_scene_use_the_same_full_icl_reference(self):
        codes = torch.zeros((150, 16))
        prompt = save({"speaker": torch.zeros(2), "codes": codes})
        audible = np.full(60_000, 0.1, dtype=np.float32)
        generate = self.mock_preview([(audible, 33, True)] * 2)
        for text, sampling in (("This is your voice in a Termag demo.", {}), ("Scene", {"temperature": 1.2})):
            self.adapter.synthesize(text, "Paired text.", prompt, combined=True, **sampling)
            settings = dict(generate.call_args.kwargs)
            [item] = settings.pop("voice_clone_prompt")
            self.assertEqual(settings, dict(text=text, language="Auto", max_new_tokens=MAX_CODEC_STEPS,
                                            temperature=sampling.get("temperature", 0.75)))
            self.assertTrue(item.icl_mode)
            self.assertFalse(item.x_vector_only_mode)
            self.assertEqual(item.ref_text, "Paired text.")
            self.assertTrue(torch.equal(item.ref_code, codes))

    def test_long_combined_reference_can_narrate_a_longer_scene(self):
        prompt = save({"speaker": torch.zeros(2), "codes": torch.zeros((500, 16))})
        audible = np.full(60_000, 0.1, dtype=np.float32)
        generate = self.mock_preview([(audible, 33, True)])
        scene = "This fixture scene exceeds the old length limit for a combined voice reference."
        self.adapter.synthesize(scene, "Paired text.", prompt, combined=True)
        self.assertEqual(generate.call_args.kwargs["text"], scene)

    def test_combined_narration_rejects_a_cap_even_when_the_waveform_looks_shorter(self):
        audible = np.full(60_000, 0.1, dtype=np.float32)
        self.mock_preview([(audible, MAX_CODEC_STEPS, False)])
        with self.assertRaises(SceneTooLong):
            self.adapter.synthesize("Scene", "Paired text.", self.prompt, combined=True)

    def test_preview_distinguishes_quiet_and_short_eos(self):
        generate = self.mock_preview([(np.zeros(60_000), 33, True), (np.ones(4000), 3, True)])
        with self.assertLogs("qwen_model") as log, self.assertRaises(PreviewIncomplete):
            self.adapter.preview("Fixed sentence", "Reference", self.prompt, "abcd")
        self.assertIn("quality=quiet", log.output[1])
        self.assertIn("quality=short", log.output[3])
        self.assertEqual(generate.call_count, 2)

    def test_preserves_waveform_shape_above_full_scale(self):
        output = self.synthesize(np.array([-1.2, -0.6, 0, 0.6, 1.2], dtype=np.float32))
        with wave.open(io.BytesIO(output), "rb") as wav:
            pcm = np.frombuffer(wav.readframes(5), dtype="<i2")
        np.testing.assert_array_equal(pcm, [-32113, -16056, 0, 16056, 32113])
