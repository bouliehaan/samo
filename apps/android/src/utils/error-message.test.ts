import { SamoHttpError } from '@samo/core/server';
import { describe, expect, it } from 'vitest';

import { describeError, SERVER_UNREACHABLE_MESSAGE } from './error-message';

describe('describeError', () => {
    it('never shows the plumbing of a dead connection', () => {
        for (const error of [
            new Error('fetch failed: java.net.ConnectException: Failed to connect to /10.0.0.2'),
            new TypeError('Network request failed'),
            new Error('Request timed out after 30000ms'),
            new SamoHttpError(530, 'Request failed (530): <html>error 1033</html>'),
        ]) {
            expect(describeError(error, 'Nope')).toBe(SERVER_UNREACHABLE_MESSAGE);
        }
    });

    it('lets the server explain a refusal', () => {
        expect(
            describeError(
                new SamoHttpError(
                    409,
                    'Request failed (409): {"error":"a playlist named \\"Mix\\" already exists"}',
                ),
                'Failed to create playlist',
            ),
        ).toBe('A playlist named "Mix" already exists');
    });

    it('falls back when there is nothing worth repeating', () => {
        expect(describeError(new SamoHttpError(500, 'Request failed (500)'), 'Save failed')).toBe(
            'Save failed (500)',
        );
        expect(describeError('odd', 'Save failed')).toBe('Save failed');
        expect(describeError(new Error('Nothing to send.'), 'Save failed')).toBe('Nothing to send.');
    });
});
