// Updates server/public_suffix_list.dat from publicsuffix.org (npm run psl). The server refuses shared rules for a
// public suffix (com, co.uk, github.io…): such a rule would apply on every site under it.
import { writeFileSync } from 'node:fs';

const res = await fetch('https://publicsuffix.org/list/public_suffix_list.dat');
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const text = await res.text();
if (!text.includes('===BEGIN ICANN DOMAINS===') || !text.includes('===BEGIN PRIVATE DOMAINS===')) throw new Error('Unexpected content');
writeFileSync(new URL('public_suffix_list.dat', import.meta.url), text);
console.log(`public_suffix_list.dat: ${text.split('\n').filter((l) => l && !l.startsWith('//')).length} rules`);
