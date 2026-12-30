/**
 * Text order for sorting lists.
 *
 * `left.localeCompare(right)` sets the language rules up again on every call in
 * Hermes, and a sort makes tens of thousands of calls. These set them up once.
 */
const COLLATOR = new Intl.Collator();
const LOOSE_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });

/** Same order as `left.localeCompare(right)`. */
export const compareText = (left: string, right: string): number => COLLATOR.compare(left, right);

/** The same, ignoring case and accents. */
export const compareTextLoosely = (left: string, right: string): number =>
    LOOSE_COLLATOR.compare(left, right);
