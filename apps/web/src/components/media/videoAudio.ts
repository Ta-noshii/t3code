import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const VideoAudio = Schema.Struct({ volume: Schema.Number, muted: Schema.Boolean });
type VideoAudio = typeof VideoAudio.Type;

const VIDEO_AUDIO_KEY = "t3code:video-audio:v1";
const DEFAULT_AUDIO: VideoAudio = { volume: 1, muted: false };

/** Volume and mute shared by every chat video and the analyzer, kept across restarts. */
export function useVideoAudio() {
  const [audio, setAudio] = useLocalStorage(VIDEO_AUDIO_KEY, DEFAULT_AUDIO, VideoAudio);
  const apply = (video: HTMLVideoElement) => {
    video.volume = audio.volume;
    video.muted = audio.muted;
  };
  const remember = (video: HTMLVideoElement) => {
    if (video.volume !== audio.volume || video.muted !== audio.muted) {
      setAudio({ volume: video.volume, muted: video.muted });
    }
  };
  return { audio, setAudio, apply, remember };
}
