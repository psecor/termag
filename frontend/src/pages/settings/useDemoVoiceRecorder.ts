import { useEffect, useRef, useState } from 'react';
import { decodeVoiceRecording } from './demoVoiceWav';

type CaptureState = 'idle' | 'permission' | 'recording' | 'processing';

export function useDemoVoiceRecorder(maxSeconds = 30, requireManualStop = false, sampleRate?: number, minSeconds?: number) {
  const [captureState, setCaptureState] = useState<CaptureState>('idle');
  const [recording, setRecording] = useState<Blob>();
  const [captureError, setCaptureError] = useState('');
  const lifetime = useRef<AbortController | null>(null);
  const stop = useRef<() => void>(() => {});

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  async function startRecording() {
    const activeSignal = lifetime.current?.signal;
    if (!activeSignal || activeSignal.aborted) return;
    const signal: AbortSignal = activeSignal;
    setCaptureError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' || typeof OfflineAudioContext === 'undefined') {
      setCaptureError('Recording needs a supported browser and a secure connection. Open Settings over HTTPS and try again.');
      return;
    }

    setCaptureState('permission');
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 1 } } });
      const tracks = stream.getTracks();
      const release = () => tracks.splice(0).forEach(track => track.stop());
      if (signal.aborted) {
        release();
        return;
      }

      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      let timer: number | undefined;
      let failed = false;
      function releaseCapture() {
        if (stop.current === stopCapture) stop.current = () => {};
        window.clearTimeout(timer);
        release();
      }
      function stopCapture() {
        if (recorder.state !== 'inactive') {
          recorder.stop();
          if (!signal.aborted) setCaptureState('processing');
        }
        releaseCapture();
      }
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => {
        failed = true;
        releaseCapture();
        signal.removeEventListener('abort', stopCapture);
        if (signal.aborted) return;
        setCaptureError('Recording was interrupted. Check your microphone and try again.');
        setCaptureState('idle');
      };
      recorder.onstop = async () => {
        releaseCapture();
        signal.removeEventListener('abort', stopCapture);
        if (signal.aborted || failed) return;
        setCaptureState('processing');
        try {
          const wav = await decodeVoiceRecording(chunks, maxSeconds, sampleRate, minSeconds);
          if (!signal.aborted) setRecording(wav);
        } catch (error) {
          if (!signal.aborted) setCaptureError(error instanceof Error ? error.message : 'Could not read the recording. Try again.');
        } finally {
          if (!signal.aborted) setCaptureState('idle');
        }
      };
      recorder.start();
      setRecording(undefined);
      setCaptureState('recording');
      stop.current = stopCapture;
      signal.addEventListener('abort', stopCapture, { once: true });
      // Leave room for encoder padding and slightly delayed browser timers.
      timer = window.setTimeout(() => {
        if (requireManualStop) failed = true;
        stopCapture();
        if (requireManualStop) {
          setCaptureError('Time ran out. Read the full passage again and press Stop recording as soon as you finish.');
          setCaptureState('idle');
        }
      }, (maxSeconds - 1) * 1000);
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (signal.aborted) return;
      setCaptureState('idle');
      setCaptureError(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Microphone access was denied. Allow microphone access in your browser and try again.'
        : 'Could not start the microphone. Check that it is connected and try again.');
    }
  }

  function clearRecording() {
    setRecording(undefined);
    setCaptureError('');
  }

  return { captureState, captureError, recording, startRecording, stopRecording: () => stop.current(), clearRecording };
}
