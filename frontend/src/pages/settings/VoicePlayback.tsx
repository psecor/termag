import React, { useEffect, useRef } from 'react';

export function VoicePlayback({ blob, label }: { blob: Blob; label: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = audioRef.current!;
    const url = URL.createObjectURL(blob);
    audio.src = url;
    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    };
  }, [blob]);
  return <div className="demo-voice-playback"><span>{label}</span><audio ref={audioRef} aria-label={label} controls preload="metadata" /></div>;
}
