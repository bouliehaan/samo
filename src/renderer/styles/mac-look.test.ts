import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '../..');
const css = readFileSync(join(here, 'mac-look.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const modules = new Map(
    readdirSync(src, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.name.endsWith('.module.css'))
        .map((entry) => [
            entry.name.replace('.module.css', ''),
            readFileSync(join(entry.parentPath, entry.name), 'utf8'),
        ]),
);

describe('mac-look.css', () => {
    it('only names classes that still exist', () => {
        const names = [...new Set(css.match(/\.fs-[\w-]+/g))];
        const missing = names.filter((name) => {
            const [, file, local] = name.match(/^\.fs-(.+?)-module-(.+)$/) ?? [];
            return !new RegExp(`\\.${local}(?![\\w-])`).test(modules.get(file) ?? '');
        });

        expect(names.length).toBeGreaterThan(50);
        expect(missing).toEqual([]);
    });

    it('clears the black that index.html paints inline, or no desktop shows through', () => {
        expect(css).toMatch(
            /html\[data-look='mac'\] body \{\s*background: transparent !important;/,
        );
    });

    it('changes nothing outside the Mac app', () => {
        const selectors = [...css.matchAll(/([^{}]+)\{/g)]
            .map((match) => match[1].trim())
            .filter((selector) => !selector.startsWith('@'));
        const loose = selectors
            .flatMap((selector) => selector.split(/,\s*(?=html|body|\.|#|:)/))
            .filter((selector) => !selector.startsWith("html[data-look='mac']"));

        expect(loose).toEqual([]);
    });
});
