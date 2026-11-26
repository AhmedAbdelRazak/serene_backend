const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { once } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const express = require("express");
const sharp = require("sharp");

test("guest artwork can be stored and retrieved without a public listing or external call", async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "serene-pod-test-"));
	const app = express();
	app.use(express.json({ limit: "50mb" }));
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const origin = `http://127.0.0.1:${server.address().port}`;
	process.env.POD_ARTWORK_DIR = directory;
	process.env.POD_ARTWORK_PUBLIC_ORIGIN = origin;
	process.env.POD_ARTWORK_MAX_STORAGE_BYTES = "1024";
	app.use("/api", require("../routes/podArtwork"));
	t.after(async () => {
		await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		for (const entry of await fs.readdir(directory)) await fs.unlink(path.join(directory, entry));
		await fs.rmdir(directory);
	});

	const endpoint = `${origin}/api/pod/artwork`;
	const upload = (body, type = "image/png", source = origin) => fetch(endpoint, {
		method: "POST",
		headers: { "Content-Type": type, Origin: source },
		body,
	});
	const png = await sharp({
		create: { width: 24, height: 36, channels: 4, background: { r: 79, g: 48, b: 40, alpha: 0.4 } },
	}).png().withMetadata({ exif: { IFD0: { Artist: "Should not be stored" } } }).toBuffer();

	assert.equal((await upload(png, "image/png", "https://another.example")).status, 403);
	assert.equal((await upload("<svg></svg>")).status, 415);
	assert.equal((await upload(png, "image/jpeg")).status, 415);
	assert.equal((await upload(Buffer.alloc(12 * 1024 * 1024 + 1))).status, 413);
	assert.equal((await fetch(endpoint)).status, 404);
	assert.equal((await fetch(`${endpoint}/missing.png`)).status, 404);

	const saved = await upload(png);
	assert.equal(saved.status, 201);
	const { public_id, url } = await saved.json();
	assert.match(public_id, /^pod-artwork\/[a-f0-9]{48}\.png$/);
	assert.equal(new URL(url).origin, origin);
	assert.equal(saved.headers.get("cache-control"), "private, no-store");

	const download = await fetch(url);
	assert.equal(download.status, 200);
	assert.equal(download.headers.get("content-type"), "image/png");
	assert.equal(download.headers.get("cache-control"), "private, no-store");
	assert.match(download.headers.get("x-robots-tag"), /noimageindex/);
	const metadata = await sharp(Buffer.from(await download.arrayBuffer())).metadata();
	assert.equal(metadata.width, 24);
	assert.equal(metadata.height, 36);
	assert.equal(metadata.hasAlpha, true);
	assert.equal(metadata.exif, undefined);

	const jpeg = await sharp({
		create: { width: 24, height: 36, channels: 3, background: "#b88762" },
	}).jpeg().toBuffer();
	const savedJpeg = await upload(jpeg, "image/jpeg");
	assert.equal(savedJpeg.status, 201);
	assert.match((await savedJpeg.json()).public_id, /\.jpg$/);

	const overQuota = await sharp(Buffer.alloc(200 * 200 * 3).map((_, index) => (index * 67) % 251), {
		raw: { width: 200, height: 200, channels: 3 },
	}).png().toBuffer();
	assert.equal((await upload(overQuota)).status, 503);
});
