/**
 * Registers the app as a player with the system before anything has played.
 *
 * macOS sends the play key and headphone buttons to the app it knows as a player, and
 * opens Apple Music when there is none. Chromium only announces us once a media element
 * has really played, so after a launch with a restored, paused session the first press
 * always went to Apple Music. A moment of silence takes the same route real playback
 * does, and pausing it leaves us registered and paused until the real player takes over.
 */

/** Chromium treats anything of 5 seconds or less as a sound effect and gives it no media keys. */
export const SILENCE_SECONDS = 10;

/** Long enough for "playing" to reach the system before "paused" does. */
const HOLD_MS = 500;

/** The session has to hold the real player before the silence leaves it, or it closes. */
const HAND_OVER_MS = 1000;

const SAMPLE_RATE = 8000;
const WAV_HEADER_BYTES = 44;
/** Unsigned 8-bit audio rests at its midpoint, not at zero. */
const SILENT_SAMPLE = 128;

export const buildSilentWav = (seconds: number): ArrayBuffer => {
    const samples = Math.round(seconds * SAMPLE_RATE);
    const buffer = new ArrayBuffer(WAV_HEADER_BYTES + samples);
    const view = new DataView(buffer);
    const writeText = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
    };

    writeText(0, 'RIFF');
    view.setUint32(4, buffer.byteLength - 8, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    writeText(36, 'data');
    view.setUint32(40, samples, true);
    new Uint8Array(buffer, WAV_HEADER_BYTES).fill(SILENT_SAMPLE);

    return buffer;
};

/**
 * Returns a function that lets go again. It also lets go by itself once real playback
 * starts. The position is what the system shows meanwhile, in place of the silence's own;
 * a duration of 0 means unknown or live.
 */
export const claimMediaKeys = ({
    duration,
    position,
}: {
    duration: number;
    position: number;
}): (() => void) => {
    const url = URL.createObjectURL(
        new Blob([buildSilentWav(SILENCE_SECONDS)], { type: 'audio/wav' }),
    );
    // Never attached to the page, so it stays out of the playback element registry's sweeps.
    const silence = new Audio(url);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let released = false;

    const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        document.removeEventListener('playing', handlePlaying, true);
        silence.pause();
        silence.removeAttribute('src');
        silence.load();
        URL.revokeObjectURL(url);
        navigator.mediaSession.setPositionState();
    };

    const handlePlaying = (event: Event) => {
        const element = event.target;
        // The waveform decodes through a muted element, which never owns the keys.
        if (!(element instanceof HTMLMediaElement) || element.muted) return;
        clearTimeout(timer);
        silence.pause();
        timer = setTimeout(release, HAND_OVER_MS);
    };

    document.addEventListener('playing', handlePlaying, true);
    navigator.mediaSession.setPositionState({
        duration: duration > 0 ? duration : Infinity,
        position: duration > 0 ? Math.min(Math.max(0, position), duration) : 0,
    });

    silence.play().then(
        () => {
            if (released || timer) return;
            timer = setTimeout(() => silence.pause(), HOLD_MS);
        },
        () => release(),
    );

    return release;
};
