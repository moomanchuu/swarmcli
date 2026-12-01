// Worker for the review checkpoint loop: the first attempt writes a draft;
// when re-prompted with reviewer feedback it writes a revised version.
import { mkdirSync, writeFileSync } from 'node:fs';
const prompt = process.env.SWARM_PROMPT ?? '';
const revised = prompt.includes('Reviewer feedback');
mkdirSync('src', {recursive: true});
writeFileSync('src/feature.ts', `export const health = () => "ok";${revised ? ' // REVISED' : ''}\n`);
console.log(revised ? 'BUILDER_REVISED' : 'BUILDER_DRAFT');
