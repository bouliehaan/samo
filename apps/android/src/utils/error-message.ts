import { isServerUnreachableError, SamoHttpError } from '@samo/core/server';

/** Always true of a dead connection, and the part somebody can act on: this
 *  phone, on this network, could not reach the address the server is at. */
export const SERVER_UNREACHABLE_MESSAGE =
    "This phone can't open a connection to the server's address from the network it's on.";

/** The server explains a refusal as `{"error":"…"}`, which the request helper
 *  keeps behind the status in its message. */
const serverExplanation = (error: SamoHttpError): string | undefined => {
    const quoted = /"error"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(error.message)?.[1];
    try {
        return quoted ? (JSON.parse(quoted) as string).trim() : undefined;
    } catch {
        return undefined;
    }
};

/**
 * What went wrong, in words for whoever is holding the phone.
 *
 * Left alone, a dead connection reads as Java's account of it ("fetch failed:
 * java.net.ConnectException: …") and a refusal as raw JSON. `fallback` covers
 * everything that has nothing better to say for itself.
 */
export const describeError = (error: unknown, fallback: string): string => {
    if (isServerUnreachableError(error)) {
        return SERVER_UNREACHABLE_MESSAGE;
    }
    if (error instanceof SamoHttpError) {
        const explanation = serverExplanation(error);
        return explanation
            ? explanation.charAt(0).toUpperCase() + explanation.slice(1)
            : `${fallback} (${error.status})`;
    }
    return (error instanceof Error && error.message.trim()) || fallback;
};
