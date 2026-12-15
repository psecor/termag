"""Qwen3-TTS Base adapter. Persist the model's ICL prompt as safetensors."""

from contextlib import contextmanager
from math import ceil
import io
import logging
import os
from pathlib import Path
from time import monotonic
import wave

import numpy as np
import torch
from qwen_tts import Qwen3TTSModel, VoiceClonePromptItem
from safetensors.torch import load, save

from service import checkpoint_languages, DEFAULT_VOICE_TEMPERATURE, PreviewIncomplete, SceneTooLong, create_app
from synthesis_progress import checkpoint, report
from transformers import StoppingCriteria, StoppingCriteriaList

LOG = logging.getLogger(__name__)
MAX_CODEC_STEPS = 384
GUIDED_AUDITION_REFERENCE_STEPS = 212
PREVIEW_CODEC_STEPS = 112
PREVIEW_ICL_REFERENCE_STEPS = 150  # 12 seconds of reference codes.
SAMPLES_PER_CODEC_STEP = 1920  # Pinned 12.5 Hz tokenizer at 24 kHz.

class CodecProgress(StoppingCriteria):
    def __call__(self, input_ids, scores, **kwargs):
        checkpoint()
        return False


class QwenModel:
    def __init__(self, checkpoint):
        torch.set_num_threads(int(os.environ.get("TERMAG_DEMO_VOICE_THREADS", "4")))
        self.model = Qwen3TTSModel.from_pretrained(
            str(Path(checkpoint).resolve()),
            device_map="cpu",
            dtype=torch.float32,
            attn_implementation="sdpa",
            local_files_only=True,
            use_safetensors=True,
        )
        self.languages = checkpoint_languages(self.model.get_supported_languages())

    def _reference_prompt(self, pcm, rate, transcript):
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        [prompt] = self.model.create_voice_clone_prompt(
            ref_audio=(audio, rate), ref_text=transcript, x_vector_only_mode=False,
        )
        return prompt

    def enroll(self, pcm, rate, transcript):
        prompt = self._reference_prompt(pcm, rate, transcript)
        return self._save_prompt(prompt.ref_spk_embedding, prompt.ref_code)

    @torch.inference_mode()
    def enroll_minute(self, pcm, rate, transcript, speaker_pcm, speaker_rate):
        prompt = self._reference_prompt(pcm, rate, transcript)
        if prompt.ref_code is None or not 0 < len(prompt.ref_code) <= GUIDED_AUDITION_REFERENCE_STEPS:
            raise PreviewIncomplete
        # The pinned speaker encoder accepts 24 kHz mono float32. Encode the
        # whole enrollment here without running the codec on the long recording.
        checkpoint()
        speaker = self._speaker_embedding(speaker_pcm, speaker_rate)
        if prompt.ref_spk_embedding.shape != speaker.shape or prompt.ref_spk_embedding.dtype != speaker.dtype:
            raise PreviewIncomplete
        return self._save_prompt(speaker, prompt.ref_code)

    @torch.inference_mode()
    def enroll_technical(self, opening, rate, transcript, recordings):
        prompt = self._reference_prompt(opening, rate, transcript)
        if prompt.ref_code is None or not 0 < len(prompt.ref_code) <= GUIDED_AUDITION_REFERENCE_STEPS:
            raise PreviewIncomplete
        # Encode at most 20 seconds at a time. Divide each take evenly so the
        # final segment isn't a few frames. Pool by sample count across all
        # segments, including the opening, without adding audio or silence.
        if not self._valid_speaker(prompt.ref_spk_embedding):
            raise PreviewIncomplete
        total = len(opening) // 2
        speaker = prompt.ref_spk_embedding * total
        for pcm in recordings:
            frame_count = len(pcm) // 2
            segment_count = ceil(frame_count / (20 * rate))
            samples = memoryview(pcm)
            for index in range(segment_count):
                checkpoint()
                start = index * frame_count // segment_count
                end = (index + 1) * frame_count // segment_count
                embedding = self._speaker_embedding(samples[start * 2:end * 2], rate)
                speaker.add_(embedding, alpha=end - start)
            total += frame_count
        speaker.div_(total)
        if not self._valid_speaker(speaker):
            raise PreviewIncomplete
        return self._save_prompt(speaker, prompt.ref_code)

    def _speaker_embedding(self, pcm, rate):
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        speaker = self.model.model.extract_speaker_embedding(audio=audio, sr=rate)
        if not self._valid_speaker(speaker):
            raise PreviewIncomplete
        return speaker

    @staticmethod
    def _valid_speaker(speaker):
        return speaker.shape == (1024,) and speaker.dtype == torch.float32 and torch.isfinite(speaker).all()

    @staticmethod
    def _save_prompt(speaker, codes):
        return save({
            "speaker": speaker.detach().cpu().contiguous(),
            "codes": codes.detach().cpu().contiguous(),
        })

    def synthesize(self, text, transcript, data, *, combined=False, temperature=DEFAULT_VOICE_TEMPERATURE, language="Auto"):
        tensors = load(data)
        prompt = VoiceClonePromptItem(
            ref_code=tensors["codes"], ref_spk_embedding=tensors["speaker"],
            x_vector_only_mode=False, icl_mode=True, ref_text=transcript,
        )
        return self._generate(text, prompt, MAX_CODEC_STEPS, temperature=temperature, require_eos=combined, language=language)

    def preview(self, text, transcript, data, trace, *, temperature=DEFAULT_VOICE_TEMPERATURE, language="English"):
        tensors = load(data)
        speaker = tensors["speaker"]
        codes = tensors["codes"]
        speaker_only = VoiceClonePromptItem(
            ref_code=None, ref_spk_embedding=speaker,
            x_vector_only_mode=True, icl_mode=False,
        )
        # Keep the fixed English text fully conditioned and try diverse decoding
        # before relying on the recording and transcript to match exactly.
        attempts = [("speaker_sample", speaker_only, 13)]
        if len(codes) <= PREVIEW_ICL_REFERENCE_STEPS:
            reference = VoiceClonePromptItem(
                ref_code=codes, ref_spk_embedding=speaker,
                x_vector_only_mode=False, icl_mode=True, ref_text=transcript,
            )
            attempts.append(("reference_sample", reference, 29))
        else:
            attempts.append(("speaker_resample", speaker_only, 29))
        for attempt, (mode, prompt, seed) in enumerate(attempts):
            if attempt:
                report("retrying")
            start = monotonic()
            LOG.warning("voice_preview_start trace=%s mode=%s", trace, mode)
            try:
                with torch.random.fork_rng(devices=[]), self._observe_stop(report_generation=attempt == 0) as stop:
                    torch.manual_seed(seed)
                    [audio], rate = self.model.generate_voice_clone(
                        text=text, language=language, voice_clone_prompt=[prompt],
                        max_new_tokens=PREVIEW_CODEC_STEPS, non_streaming_mode=True,
                        do_sample=True, top_k=30, temperature=temperature,
                        repetition_penalty=1.08, subtalker_dosample=True,
                    )
            except Exception:
                LOG.warning("voice_preview trace=%s mode=%s elapsed_ms=%d stop=runtime_error",
                            trace, mode, round((monotonic() - start) * 1000))
                raise
            valid = self._valid_audio(audio, rate)
            rms = float(np.sqrt(np.mean(audio.astype(np.float64) ** 2))) if valid and len(audio) else 0.0
            reason, steps = stop
            if not valid:
                quality = "invalid"
            elif len(audio) < rate:
                quality = "short"
            elif rms < 0.001:
                quality = "quiet"
            else:
                quality = "audible"
            LOG.warning(
                "voice_preview trace=%s mode=%s elapsed_ms=%d stop=%s steps=%d samples=%d seconds=%.3f rms=%.6f quality=%s",
                trace, mode, round((monotonic() - start) * 1000), reason, steps,
                audio.size, audio.size / rate if valid else 0.0, rms, quality,
            )
            if reason == "eos" and quality == "audible":
                return self._wav(audio, rate)
        raise PreviewIncomplete

    @contextmanager
    def _observe_stop(self, *, inspect=True, report_generation=True):
        # qwen-tts 0.1.1 omits the last generation step from its decoded
        # waveform. Inspect the pinned talker's result before that conversion.
        # The runtime uses synchronous processes, with one request per worker.
        talker = self.model.model.talker
        generate = talker.generate
        stop = ["unknown", 0]

        def observe(*args, **kwargs):
            if report_generation:
                report("generating")
            criteria = kwargs.get("stopping_criteria") or []
            kwargs["stopping_criteria"] = StoppingCriteriaList([*criteria, CodecProgress()])
            result = generate(*args, **kwargs)
            report("rendering")
            if not inspect:
                return result
            tokens = result.sequences[0]
            steps = tokens.numel()
            if steps and int(tokens[-1]) == kwargs["eos_token_id"]:
                stop[:] = ["eos", steps]
            elif steps >= kwargs["max_new_tokens"]:
                stop[:] = ["frame_limit", steps]
            else:
                stop[:] = ["unknown", steps]
            return result

        talker.generate = observe
        try:
            yield stop
        finally:
            talker.generate = generate

    @staticmethod
    def _valid_audio(audio, rate):
        return (audio.ndim == 1 and rate == 24_000 and len(audio) <= 32 * rate
                and np.isfinite(audio).all())

    def _generate(self, text, prompt, max_steps, *, temperature, require_eos=False, language="Auto"):
        with self._observe_stop(inspect=require_eos) as stop:
            [audio], rate = self.model.generate_voice_clone(
                text=text, language=language, voice_clone_prompt=[prompt], max_new_tokens=max_steps,
                temperature=temperature,
            )
        if not self._valid_audio(audio, rate):
            raise ValueError("Invalid model output")
        if stop[0] == "frame_limit" or len(audio) >= (max_steps - 1) * SAMPLES_PER_CODEC_STEP:
            raise SceneTooLong
        if not len(audio) or require_eos and stop[0] != "eos":
            raise PreviewIncomplete
        return self._wav(audio, rate)

    @staticmethod
    def _wav(audio, rate):
        # Scale the whole waveform to preserve its shape when Qwen exceeds PCM full scale.
        peak = float(np.max(np.abs(audio)))
        if peak > 0.98:
            audio = audio * (0.98 / peak)
        pcm = np.rint(audio * 32768).astype("<i2")
        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            wav.writeframes(pcm.tobytes())
        return output.getvalue()


def app_from_env():
    os.umask(0o077)
    token = os.environ["TERMAG_DEMO_VOICE_TOKEN"]
    directory = os.environ["TERMAG_DEMO_VOICE_STATE"]
    return create_app(QwenModel(os.environ["TERMAG_DEMO_VOICE_MODEL"]), directory, token)
