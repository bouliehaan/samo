import { describe, expect, it } from 'vitest';

import { buildSilentWav, SILENCE_SECONDS } from './claim-media-keys';

const text = (buffer: ArrayBuffer, offset: number, length: number) =>
    String.fromCharCode(...new Uint8Array(buffer, offset, length));

describe('buildSilentWav', () => {
    it('is a WAV file whose sizes add up', () => {
        const wav = buildSilentWav(2);
        const view = new DataView(wav);

        expect(text(wav, 0, 4)).toBe('RIFF');
        expect(text(wav, 8, 8)).toBe('WAVEfmt ');
        expect(text(wav, 36, 4)).toBe('data');
        expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
        expect(view.getUint32(40, true)).toBe(wav.byteLength - 44);
        expect(view.getUint32(40, true) / view.getUint32(28, true)).toBe(2);
    });

    it('holds nothing but silence', () => {
        const samples = new Uint8Array(buildSilentWav(1), 44);

        expect(samples.every((sample) => sample === 128)).toBe(true);
    });

    it('is longer than what Chromium takes for a sound effect', () => {
        expect(SILENCE_SECONDS).toBeGreaterThan(5);
    });
});
