// make.fun sandbox entrypoint: copy the bind receipt to the output
// directory. Offline, no secrets, nothing else is scored.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [join(here, 'PREDICTED.json'), '/bot/PREDICTED.json', 'PREDICTED.json'];
const source = candidates.find((p) => existsSync(p));
if (!source) throw new Error('PREDICTED.json not found beside main.ts');
mkdirSync('/output', { recursive: true });
copyFileSync(source, '/output/PREDICTED.json');
