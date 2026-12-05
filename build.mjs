// Builds the unpacked extension into dist/.
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { deflateRawSync, deflateSync } from 'node:zlib';

const out = 'dist';
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/icons`, { recursive: true });
mkdirSync(`${out}/autoconsent`, { recursive: true });

await esbuild.build({
	entryPoints: ['src/background.js', 'src/content.js', 'src/options.js'],
	outdir: out,
	bundle: true,
	format: 'iife',
	target: 'chrome111',
	legalComments: 'none',
	logLevel: 'warning',
});

for (const f of ['manifest.json', 'options.html']) cpSync(`src/${f}`, `${out}/${f}`);
for (const f of ['rules.json', 'compact-rules.json']) {
	cpSync(`node_modules/@duckduckgo/autoconsent/rules/${f}`, `${out}/autoconsent/${f}`);
}
cpSync('node_modules/@duckduckgo/autoconsent/LICENSE', `${out}/autoconsent/LICENSE`);

// ---- icons: a bitten cookie, drawn with 4x supersampling ----

function crc32(buf) {
	let c, crc = 0xffffffff;
	for (const b of buf) {
		c = (crc ^ b) & 0xff;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crc = (crc >>> 8) ^ c;
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function png(size, pixel) {
	const raw = Buffer.alloc(size * (size * 4 + 1));
	for (let y = 0; y < size; y++) {
		raw[y * (size * 4 + 1)] = 0;
		for (let x = 0; x < size; x++) raw.set(pixel(x, y), y * (size * 4 + 1) + 1 + x * 4);
	}
	const chunk = (type, data) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const td = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(td));
		return Buffer.concat([len, td, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr.set([8, 6, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

const chips = [[0.38, 0.35, 0.09], [0.62, 0.55, 0.08], [0.35, 0.65, 0.085], [0.55, 0.78, 0.06], [0.72, 0.36, 0.0]];
function cookieColor(u, v) {
	const d = Math.hypot(u - 0.5, v - 0.5);
	if (d > 0.46) return null;
	if (Math.hypot(u - 0.86, v - 0.16) < 0.2) return null; // bite
	for (const [cx, cy, r] of chips) if (Math.hypot(u - cx, v - cy) < r) return [74, 44, 22, 255];
	return d > 0.42 ? [160, 98, 40, 255] : [214, 150, 80, 255];
}

/** Distance from point p to the segment a–b. */
function segDist([px, py], [ax, ay], [bx, by]) {
	const dx = bx - ax;
	const dy = by - ay;
	const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
	return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

// Toolbar icon after a click on the page: a red ✗ (reject) or green ✓ (accept) disc over the cookie.
const MARK = { cx: 0.7, cy: 0.7, r: 0.3, gap: 0.06, width: 0.065 };
const MARKS = {
	reject: { color: [220, 38, 38, 255], strokes: [[[0.6, 0.6], [0.8, 0.8]], [[0.8, 0.6], [0.6, 0.8]]] },
	accept: { color: [22, 163, 74, 255], strokes: [[[0.57, 0.71], [0.66, 0.8]], [[0.66, 0.8], [0.83, 0.6]]] },
};
function markedColor(variant) {
	return (u, v) => {
		const d = Math.hypot(u - MARK.cx, v - MARK.cy);
		if (d < MARK.r) return variant.strokes.some(([a, b]) => segDist([u, v], a, b) < MARK.width) ? [255, 255, 255, 255] : variant.color;
		if (d < MARK.r + MARK.gap) return null; // transparent ring separating the disc from the cookie
		return cookieColor(u, v);
	};
}

function cookiePng(size, color = cookieColor) {
	const S = 4;
	return png(size, (x, y) => {
		const acc = [0, 0, 0, 0];
		for (let sy = 0; sy < S; sy++)
			for (let sx = 0; sx < S; sx++) {
				const c = color((x + (sx + 0.5) / S) / size, (y + (sy + 0.5) / S) / size);
				if (c) for (let i = 0; i < 4; i++) acc[i] += c[i];
			}
		const a = acc[3] / (S * S);
		return a ? [acc[0] / (acc[3] / 255), acc[1] / (acc[3] / 255), acc[2] / (acc[3] / 255), a].map(Math.round) : [0, 0, 0, 0];
	});
}

for (const size of [16, 32, 48, 128]) writeFileSync(`${out}/icons/${size}.png`, cookiePng(size));
for (const [name, variant] of Object.entries(MARKS)) {
	for (const size of [16, 32]) writeFileSync(`${out}/icons/${name}-${size}.png`, cookiePng(size, markedColor(variant)));
}

// favicon.ico for cookies.vrana.cz: PNG images inside an ICO container. Committed, because the server has no build step.
function ico(sizes) {
	const images = sizes.map((size) => cookiePng(size));
	const header = Buffer.alloc(6 + 16 * sizes.length);
	header.writeUInt16LE(1, 2); // type: icon
	header.writeUInt16LE(sizes.length, 4);
	let offset = header.length;
	sizes.forEach((size, i) => {
		const e = 6 + 16 * i;
		header[e] = header[e + 1] = size; // width, height (< 256)
		header.writeUInt16LE(1, e + 4); // planes
		header.writeUInt16LE(32, e + 6); // bits per pixel
		header.writeUInt32LE(images[i].length, e + 8);
		header.writeUInt32LE(offset, e + 12);
		offset += images[i].length;
	});
	return Buffer.concat([header, ...images]);
}
writeFileSync('server/public/favicon.ico', ico([16, 32, 48]));

// ---- Firefox: the same bundle with a Firefox manifest ----
// Firefox runs MV3 backgrounds as event pages (background.scripts), needs a gecko id (also for storage.sync),
// and since Firefox 140 declares data collection. Uploading is optional and asked for in the options page
// (DATA_COLLECTION in src/share.js must list the same types).
const ff = 'dist-firefox';
rmSync(ff, { recursive: true, force: true });
cpSync(out, ff, { recursive: true });
const manifest = JSON.parse(readFileSync('src/manifest.json', 'utf8'));
if (manifest.description.length > 132) throw new Error(`manifest description has ${manifest.description.length} characters, the Chrome Web Store allows 132`);
delete manifest.minimum_chrome_version;
manifest.background = { scripts: ['background.js'] };
manifest.browser_specific_settings = {
	gecko: {
		id: 'cookies-whatever@vrana.cz',
		strict_min_version: '140.0',
		data_collection_permissions: { required: ['none'], optional: ['browsingActivity', 'websiteActivity'] },
	},
	gecko_android: { strict_min_version: '142.0' }, // data consent came to Firefox for Android in 142
};
writeFileSync(`${ff}/manifest.json`, JSON.stringify(manifest, null, '\t') + '\n');

// ---- ZIPs to upload to the Chrome Web Store and addons.mozilla.org ----
// manifest.json must be at the archive root and paths must use '/'. The fixed date makes builds reproducible.
function zip(dir) {
	const names = readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => `${e.parentPath}/${e.name}`.slice(dir.length + 1).replaceAll('\\', '/'))
		.sort();
	const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const name of names) {
		const data = readFileSync(`${dir}/${name}`);
		const packed = deflateRawSync(data, { level: 9 });
		const nameBuf = Buffer.from(name);
		const fields = (h, at) => {
			h.writeUInt16LE(20, at); // version needed
			h.writeUInt16LE(0x0800, at + 2); // UTF-8 names
			h.writeUInt16LE(8, at + 4); // deflate
			h.writeUInt16LE(0, at + 6); // time
			h.writeUInt16LE(DOS_DATE, at + 8);
			h.writeUInt32LE(crc32(data), at + 10);
			h.writeUInt32LE(packed.length, at + 14);
			h.writeUInt32LE(data.length, at + 18);
			h.writeUInt16LE(nameBuf.length, at + 22);
		};
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		fields(local, 4);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4); // version made by
		fields(central, 6);
		central.writeUInt32LE(offset, 42);
		locals.push(local, nameBuf, packed);
		centrals.push(central, nameBuf);
		offset += local.length + nameBuf.length + packed.length;
	}
	const cd = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(names.length, 8);
	end.writeUInt16LE(names.length, 10);
	end.writeUInt32LE(cd.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cd, end]);
}
const zips = { 'cookies-whatever-chrome.zip': out, 'cookies-whatever-firefox.zip': ff };
for (const [file, dir] of Object.entries(zips)) writeFileSync(file, zip(dir));

console.log('Built', out, ff, ...Object.keys(zips));
