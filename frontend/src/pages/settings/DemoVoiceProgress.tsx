import type { DemoVoiceProgress as Progress } from '../../services/api';

const labels: Record<Progress['phase'], string> = {
  waiting: 'Waiting for the voice runtime…',
  preparing: 'Preparing the voice and text…',
  generating: 'Generating speech…',
  rendering: 'Rendering and checking audio…',
  retrying: 'Retrying the voice sample…',
};

export function DemoVoiceProgress({ progress, message }: { progress?: Progress; message: string }) {
  return <div className="demo-voice-status">
    <span role="status">{progress ? labels[progress.phase] : message}</span>{' '}
    {progress && <span>{progress.elapsedSeconds}s elapsed</span>}
  </div>;
}
