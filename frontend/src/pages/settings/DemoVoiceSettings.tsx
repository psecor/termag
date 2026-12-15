import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, ButtonGroup, Checkbox } from '@launchpad-ui/components';
import { demoVoiceApi, type DemoVoiceStatus, type DemoVoiceProfileStatus, type DemoVoiceReading, type DemoVoiceLanguage } from '../../services/api';
import { LP_THEME } from '../../launchpad/theme';
import { voiceWavBase64 } from './demoVoiceWav';
import { demoVoiceError } from './demoVoiceError';
import { VoicePlayback } from './VoicePlayback';
import { ConfirmModal } from './redesign/ConfirmModal';
import { SettingsCard, SettingsGroup, SettingsRow } from './redesign/ui';
import { useDemoVoiceRecorder } from './useDemoVoiceRecorder';
import './demoVoiceSettings.css';
import { DemoVoiceProgress } from './DemoVoiceProgress';
import type { DemoVoiceProgress as Progress } from '../../services/api';

type Request = 'load' | 'prepare' | 'save' | 'delete' | 'preview' | 'temperature';

// Keep these scripts in sync with TECHNICAL_READINGS in voice-runtime/service.py.
export const VOICE_READINGS = [
  "The flag checks for a team attribute on the signed-in account. Everyone else still sees the familiar search box. Let me switch to a test account so you can see both paths. See how the same query brings up a filter on this side? Support can try that filter on real cases and tell us where it gets in the way. Before I leave, I want to check one more thing. Does the regular search still work when the new service is slow? I'll run that test separately.",
  "Watch the chart as we move from five percent to ten. The percentage applies to accounts, so a person shouldn't flip between layouts each time they reload. I usually wait here long enough to see a normal burst of traffic. Error rates look steady, but the checkout chart just jumped. Is that our change, or did the same thing happen for accounts on the old path? Compare the two lines before turning the dial again. If completions drop for the new group, I'll return the flag to five percent while we look at the failed requests. The release can wait.",
  "The reviewer noticed that the save button stayed disabled after a failed request. I'm halfway through another change, so I'll open this pull request in a separate Termag worktree. That gives me a fresh copy of the review branch and leaves the files in my other session alone. First I'll make the failure happen with a fake server response. There it is. The button never comes back, even though the message says to try again. After the fix, I'll click twice to check we still block a duplicate save. Then I'll push the small patch and reply with what I tested.",
  "Could you run the browser test on a separate box while I read the server logs? I'll send the branch name, the setup steps, and the exact action that failed. Open Settings, change the display name, and reload before doing anything else. I want to know whether the old value comes back or just flashes for a moment. Please capture the response status and the time you clicked save. Use the disposable account so nobody changes their own settings by accident. When the result comes back to this Termag chat, I can line up those details with the request trace.",
  "The page feels slow after you click Open, but where is the time going? I have a trace from before the change and another from this morning. Both are for the same test project. The database calls take about as long in each one. Look at the gap after the server has already returned the list. The browser fetches the details for every row before drawing any of them. Let's try drawing the list first and loading details when a row opens. Then we'll repeat the test with a short list and a long one to see what actually improved.",
  "For this pull request, I want the video to show the retry from start to finish. I'll use a disposable account on the branch and make the first save fail on purpose. After the error appears, I'll pause long enough for someone to read it, then save again and reload the page. The narration can say what the second try proves while the form is still visible. I'll check that the captions stay clear of the buttons and that the recording doesn't show account details. Once the approved narration is ready, I'll attach the finished video to the pull request."
];
export const READING_OPENING = "I turned the new search on for our support team this morning.";
const LEGACY_RECORDING_TEXTS = [READING_OPENING, ...VOICE_READINGS];
const ENROLLMENT_SAMPLE_RATE = 24_000;

export function DemoVoiceSettings({ classic = false }: { classic?: boolean }) {
  const [language, setLanguage] = useState<DemoVoiceLanguage>();
  const languageArgs: [] | [DemoVoiceLanguage] = language ? [language] : [];
  const [languages, setLanguages] = useState<Record<string, string>>({});
  const [source, setSource] = useState<string>();
  const languageName = language ? languages[language] ?? language : 'legacy (language unspecified)';
  const sourceName = source === 'legacy' ? 'legacy' : source && (languages[source] ?? source);
  const [readings, setReadings] = useState<DemoVoiceReading[]>();
  const readingTexts = readings?.map(reading => reading.text) ?? VOICE_READINGS;
  const opening = readings?.[0].opening ?? READING_OPENING;
  const recordingTexts = readings ? [opening, ...readingTexts] : LEGACY_RECORDING_TEXTS;
  const [status, setStatus] = useState<DemoVoiceStatus>();
  const temperatureId = useId();
  const [savedTemperature, setSavedTemperature] = useState<number>();
  const [temperature, setTemperature] = useState<number>();
  const [technicalReady, setTechnicalReady] = useState(false);
  const [request, setRequest] = useState<Request | null>('load');
  const [error, setError] = useState('');
  const [revoked, setRevoked] = useState(false);
  const [editing, setEditing] = useState(false);
  const [takes, setTakes] = useState<(Blob | undefined)[]>(recordingTexts.map(() => undefined));
  const [takeIndex, setTakeIndex] = useState(0);
  const [retaking, setRetaking] = useState(false);
  const [sample, setSample] = useState<{ id: string; audio: Blob }>();
  const [consent, setConsent] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [preview, setPreview] = useState<Blob>();
  const [progress, setProgress] = useState<Progress>();
  const lifetime = useRef<AbortController | null>(null);
  const preparation = useRef<AbortController | null>(null);
  const { captureState, captureError, recording, startRecording, stopRecording, clearRecording } =
    useDemoVoiceRecorder(takeIndex === 0 ? 17 : 150, true, ENROLLMENT_SAMPLE_RATE, takeIndex === 0 ? 2 : 3);
  const ready = status === 'ready';
  const canManage = ready || status === 'not_enrolled';
  const canPreview = (ready || !!source) && (!language || !!readings);
  const formOpen = editing;
  const busy = request !== null;
  const workingOnTake = captureState !== 'idle';
  const kept = takes.filter((take): take is Blob => take !== undefined);
  const keptReadings = takes.slice(1).filter((take, index) => take && (index !== 0 || takes[0])).length;
  const recordedSeconds = Math.round(kept.reduce((seconds, take) =>
    seconds + Math.max(0, take.size - 44) / (ENROLLMENT_SAMPLE_RATE * 2), 0));

  function applyStatus(result: DemoVoiceProfileStatus) {
    setStatus(result.status);
    setSource(result.source);
    setReadings(result.readings);
    setTechnicalReady(result.technicalReadings === true);
  }

  async function run(task: Request, signal: AbortSignal) {
    setRequest(task);
    setError('');
    const report = (value: Progress) => { if (!signal.aborted) setProgress(value); };
    let recoveringPreview = false;
    try {
      switch (task) {
        case 'load': {
          const saved = await demoVoiceApi.temperature(signal);
          if (signal.aborted) return;
          setSavedTemperature(saved);
          setTemperature(saved);
          // Require language support before resuming a preview during a rolling update.
          let refreshStatus = !language;
          if (language) {
            const selected = await demoVoiceApi.status(signal, language);
            if (signal.aborted) return;
            applyStatus(selected);
            refreshStatus = selected.status === 'busy';
            if (!selected.readings && !refreshStatus) return;
          }
          // An active preview can hold the runtime slot needed by profile status.
          recoveringPreview = true;
          const pending = await demoVoiceApi.preview(signal, report, true, ...languageArgs);
          recoveringPreview = false;
          if (signal.aborted) return;
          setPreview(pending);
          setProgress(undefined);
          if (refreshStatus) {
            const result = await demoVoiceApi.status(signal, ...languageArgs);
            if (!signal.aborted) applyStatus(result);
          }
          break;
        }
        case 'prepare': {
          if (kept.length !== recordingTexts.length || !consent) return;
          setProgress({ phase: 'waiting', elapsedSeconds: 0 });
          const audio: string[] = [];
          for (const recording of kept) {
            audio.push(await voiceWavBase64(recording));
            if (signal.aborted) return;
          }
          const result = await demoVoiceApi.prepare(audio.slice(1).map((audioWavBase64, index) => ({
            audioWavBase64, transcript: readingTexts[index],
            ...(index === 0 ? { opening: { audioWavBase64: audio[0], transcript: opening } } : {}),
          })), signal, report, ...languageArgs);
          if (signal.aborted) void demoVoiceApi.discard(result.id, ...languageArgs).catch(() => {});
          else setSample(result);
          break;
        }
        case 'save': {
          if (!sample || !consent) return;
          await demoVoiceApi.save(sample.id, signal, ...languageArgs);
          if (!signal.aborted) {
            setStatus('ready');
            setSource(language);
            setPreview(sample.audio);
            closeForm(false);
          }
          break;
        }
        case 'delete':
          await demoVoiceApi.remove(signal, ...languageArgs);
          const remaining = language ? await demoVoiceApi.status(signal, language) : undefined;
          if (!signal.aborted) {
            // Deleting the legacy profile does not change the runtime's recording
            // support, so keep the capability state instead of requiring a reload.
            if (remaining) applyStatus(remaining);
            else { setStatus('not_enrolled'); setSource(undefined); }
            setPreview(undefined);
            closeForm();
          }
          break;
        case 'temperature': {
          if (temperature === undefined) return;
          await demoVoiceApi.saveTemperature(temperature, signal);
          if (!signal.aborted) {
            setSavedTemperature(temperature);
            setPreview(undefined);
            discardSample();
          }
          break;
        }
        case 'preview': {
          setProgress({ phase: 'waiting', elapsedSeconds: 0 });
          const wav = language ? await demoVoiceApi.preview(signal, report, false, language) : await demoVoiceApi.preview(signal, report);
          if (wav && !signal.aborted) setPreview(wav);
          break;
        }
      }
    } catch (cause) {
      const fallback = {
        load: recoveringPreview ? 'Could not recover the synthesized preview.' : 'Could not load your voice profile.',
        prepare: 'Could not generate a voice sample.', save: 'Could not save your voice.',
        temperature: 'Could not save voice temperature.',
        delete: 'Could not delete your voice profile.', preview: 'Could not generate the synthesized preview.',
      }[task];
      const { message, disabled, code } = await demoVoiceError(cause, fallback);
      if (!signal.aborted) {
        const mutation = task === 'save' || task === 'delete';
        if (disabled) {
          disableEnrollment(message);
          return;
        } else if (code === 'sample_expired' || (task === 'prepare' && code === 'request_expired')) {
          setSample(undefined);
        } else if (mutation || recoveringPreview) {
          // A lost mutation response can leave the result unknown. Clear any
          // preview generated from the previous profile before refreshing.
          if (mutation) setPreview(undefined);
          if (recoveringPreview) setProgress(undefined);
          const result = await demoVoiceApi.status(signal, ...languageArgs).catch(() => ({ status: 'unavailable' as const }));
          if (signal.aborted) return;
          applyStatus(result);
        }
        setError(message);
      }
    } finally {
      if (!signal.aborted) {
        setProgress(undefined);
        setRequest(null);
      }
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const supported = await demoVoiceApi.languages(controller.signal);
        if (!controller.signal.aborted) setLanguages(supported);
      } catch { /* The legacy profile remains available on older servers. */ }
    })();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void run('load', controller.signal);
    return () => controller.abort();
  }, [language]);

  function perform(task: Request) {
    const signal = lifetime.current?.signal;
    if (!signal || busy) return;
    if (task === 'prepare') {
      const controller = new AbortController();
      preparation.current = controller;
      void run(task, AbortSignal.any([signal, controller.signal])).finally(() => {
        if (preparation.current === controller) preparation.current = null;
      });
    } else void run(task, signal);
  }

  function disableEnrollment(message: string) {
    setRevoked(true);
    applyStatus({ status: 'unavailable' });
    setPreview(undefined);
    setConfirmDelete(false);
    closeForm();
    setError(message);
  }

  function discardSample() {
    if (sample) void demoVoiceApi.discard(sample.id, ...languageArgs).catch(() => {});
    setSample(undefined);
  }

  function closeForm(discard = true) {
    if (preparation.current) {
      preparation.current.abort();
      setRequest(null);
      setProgress(undefined);
    }
    if (discard) discardSample();
    else setSample(undefined);
    clearRecording();
    setTakes(recordingTexts.map(() => undefined));
    setTakeIndex(0);
    setRetaking(false);
    setConsent(false);
    setEditing(false);
    setError('');
  }

  function editTake(index: number) {
    discardSample();
    clearRecording();
    setTakeIndex(index);
    setRetaking(true);
    setError('');
  }

  function keepTake() {
    const next = takes.map((take, index) => index === takeIndex ? recording : take);
    setTakes(next);
    setRetaking(false);
    clearRecording();
    const missing = next.findIndex(take => !take);
    if (missing !== -1) setTakeIndex(missing);
  }

  const message = request === 'load' ? 'Checking your voice profile…'
    : request === 'prepare' ? 'Generating your voice sample…'
    : request === 'save' ? (ready ? 'Saving replacement…' : 'Enrolling your voice…')
    : request === 'temperature' ? 'Saving voice temperature…'
    : request === 'delete' ? 'Deleting your voice profile…'
    : request === 'preview' ? 'Waiting for the voice runtime…'
    : ready ? 'Your demo voice is ready.'
    : status === 'not_enrolled' && sourceName ? `Uses your ${sourceName} saved voice for ${languageName} output.`
    : status === 'not_enrolled' ? 'No voice profile enrolled.'
    : status === 'busy' ? 'Checking your voice profile timed out or another request is in progress. Try again shortly.'
    : status === 'unavailable' ? 'Demo voice enrollment is currently unavailable.'
    : '';

  const content = <div className={`${LP_THEME} demo-voice-settings`}>
    <label className="demo-voice-language">Voice language
      <select value={language ?? ''} disabled={busy || workingOnTake || editing || confirmDelete || revoked} onChange={event => {
        closeForm();
        setPreview(undefined);
        setStatus(undefined);
        setSource(undefined);
        setReadings(undefined);
        setRequest('load');
        setLanguage((event.currentTarget.value || undefined) as DemoVoiceLanguage | undefined);
      }}>
        <option value="">Legacy (language unspecified)</option>
        {Object.entries(languages).map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
      </select>
    </label>
    <DemoVoiceProgress progress={progress} message={message} />
    {error && <p role="alert" className="demo-voice-error">{error}</p>}
    {!revoked && temperature !== undefined && <div className="demo-voice-temperature">
      <label htmlFor={temperatureId}>Temperature</label>
      <output htmlFor={temperatureId}>{temperature.toFixed(2)}</output>
      <p id={`${temperatureId}-help`}>Higher values make delivery more varied. Lower values make it more consistent.</p>
      <input id={temperatureId} type="range" min={0.6} max={1.3} step={0.05} value={temperature}
        aria-describedby={`${temperatureId}-help`} aria-valuetext={temperature.toFixed(2)}
        disabled={busy || workingOnTake} onChange={event => setTemperature(event.currentTarget.valueAsNumber)} />
      <Button size="small" variant="default" isDisabled={busy || workingOnTake || temperature === savedTemperature}
        onPress={() => perform('temperature')}>Save temperature</Button>
    </div>}
    {!revoked && !canManage && !busy && <Button size="small" variant="default" onPress={() => perform('load')}>Check again</Button>}
    {canManage && !editing && <>
      <ButtonGroup className="demo-voice-actions">
        {canPreview && <Button size="small" variant="default" isDisabled={busy} onPress={() => perform('preview')}>
          {preview ? 'Regenerate saved voice sample' : 'Hear saved voice'}
        </Button>}
        <Button size="small" variant="primary" isDisabled={busy || !technicalReady} onPress={() => { setError(''); setEditing(true); }}>
          {ready ? 'Replace voice' : source ? `Record a ${languageName} voice` : 'Set up my voice'}
        </Button>
        {ready && <Button size="small" variant="destructive" isDisabled={busy} onPress={() => setConfirmDelete(true)}>Delete voice</Button>}
      </ButtonGroup>
      {!technicalReady && <p>{language ? 'Guided readings and a fixed preview are unavailable for this language. You can still narrate with a saved voice.' : 'New recordings are temporarily unavailable.'} <Button size="small" variant="minimal" isDisabled={busy} onPress={() => perform('load')}>Check again</Button></p>}
      {preview && <VoicePlayback blob={preview} label="Synthesized preview of your active voice" />}
    </>}
    {canManage && formOpen && <div className="demo-voice-take">
      {ready && <p>Your current voice stays active until you save the replacement.</p>}
      <p>Read six technical passages aloud at your usual pace. Reading one starts with a short sentence recorded separately. Stop after the last word of each recording.</p>
      <p aria-live="polite">{keptReadings} of {VOICE_READINGS.length} readings kept{kept.length > 0 && ` · ${recordedSeconds} seconds recorded`}</p>
      {(!takes[takeIndex] || recording || captureError || workingOnTake || retaking) && <>
        <p>Reading {Math.max(1, takeIndex)} of {VOICE_READINGS.length}{takeIndex === 0 ? ' · Opening sentence' : takeIndex === 1 ? ' · Continue the passage' : ''}</p>
        {readings && <h4>{readings[Math.max(0, takeIndex - 1)].title}</h4>}
        <blockquote>{recordingTexts[takeIndex]}</blockquote>
        <p>{takeIndex === 0 ? 'Give yourself up to 16 seconds for this sentence.' : 'You have up to two minutes and 29 seconds for this part.'}</p>
        <ButtonGroup className="demo-voice-actions">
          {captureState === 'recording'
            ? <Button size="small" variant="primary" onPress={stopRecording}>Stop recording</Button>
            : <Button size="small" variant={recording ? 'default' : 'primary'} isDisabled={workingOnTake || busy} onPress={() => { setError(''); void startRecording(); }}>
              {recording ? 'Record again' : captureError ? 'Retry microphone' : 'Start recording'}
            </Button>}
          {recording && <Button size="small" variant="primary" isDisabled={workingOnTake || busy} onPress={keepTake}>{takeIndex === 0 ? 'Keep opening sentence' : 'Keep reading'}</Button>}
        </ButtonGroup>
        <div role="status" className="demo-voice-status">
          {captureState === 'permission' && 'Waiting for microphone permission…'}
          {captureState === 'recording' && 'Recording…'}
          {captureState === 'processing' && 'Preparing local playback…'}
          {captureState === 'idle' && recording && 'Check that the whole reading is audible and matches the text.'}
        </div>
        {captureError && <p role="alert" className="demo-voice-error">{captureError}</p>}
        {recording && <VoicePlayback blob={recording} label="Local playback of your recording" />}
      </>}
      {kept.length > 0 && <details className="demo-voice-recordings">
        <summary>Review or retake recordings</summary>
        {takes.map((take, index) => take && <div key={index} className="demo-voice-kept-reading">
          <VoicePlayback blob={take} label={index === 0 ? 'Playback of reading 1 opening sentence' : `Playback of reading ${index}${index === 1 ? ' continuation' : ''}`} />
          <Button size="small" variant="minimal" isDisabled={busy || workingOnTake} onPress={() => editTake(index)}>{index === 0 ? 'Retake opening sentence' : `Retake reading ${index}${index === 1 ? ' continuation' : ''}`}</Button>
        </div>)}
      </details>}
      {kept.length === recordingTexts.length && !retaking && <>
        <p>All six readings help model your voice. Termag also uses the opening sentence as a short pronunciation reference when it generates your sample and narration.</p>
        <Checkbox isSelected={consent} isDisabled={busy} onChange={checked => {
          if (!checked) discardSample();
          setConsent(checked);
        }}>I confirm I read all six passages in my own voice and consent to Termag using them to synthesize my narration.</Checkbox>
        {sample ? <>
          <VoicePlayback blob={sample.audio} label="Generated voice sample" />
          <Button size="small" variant="primary" isDisabled={busy || !consent} onPress={() => perform('save')}>Save voice</Button>
        </> : <Button size="small" variant="primary" isDisabled={busy || !consent} onPress={() => perform('prepare')}>Generate sample</Button>}
      </>}
      <Button size="small" variant="minimal" isDisabled={(busy && request !== 'prepare') || workingOnTake} onPress={() => closeForm()}>Cancel</Button>
    </div>}
    {confirmDelete && <ConfirmModal destructive title={`Delete your ${languageName} demo voice?`}
      detail={language ? `Termag will remove your ${languageName} enrollment.` : "Termag will remove your legacy enrollment and all of its saved styles. Its language is unspecified."}
      confirmLabel="Delete voice" onCancel={() => setConfirmDelete(false)}
      onConfirm={() => { setConfirmDelete(false); perform('delete'); }} />}
  </div>;

  return classic ? (
    <section className="dash-section" id="demo-voice" aria-labelledby="demo-voice-heading">
      <div className="dash-section-title" id="demo-voice-heading">Demo voice</div>
      <div className="dash-card demo-voice-classic">{content}</div>
    </section>
  ) : (
    <SettingsGroup title="Demo voice" id="demo-voice">
      <SettingsCard><SettingsRow title="Narrate feature demos with your voice">{content}</SettingsRow></SettingsCard>
    </SettingsGroup>
  );
}
