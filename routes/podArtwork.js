const express = require("express");
const { isIP } = require("node:net");
const {
	ACCEPTED_TYPES,
	MAX_UPLOAD_BYTES,
	PUBLIC_ORIGIN,
	PodArtworkError,
	getArtworkPath,
	saveArtwork,
} = require("../services/podArtwork");

const router = express.Router();
const UPLOAD_WINDOW_MS = 60_000;
const MAX_UPLOADS_PER_CLIENT = 24;
const MAX_UPLOADS_PER_WINDOW = 150;
const MAX_ACTIVE_UPLOADS = 3;
const MAX_ACTIVE_PER_CLIENT = 2;
const clients = new Map();
let resetAt = 0;
let totalAttempts = 0;
let activeUploads = 0;

function privateHeaders(req, res, next) {
	res.removeHeader("Access-Control-Allow-Origin");
	res.set({
		"Cache-Control": "private, no-store",
		"Content-Security-Policy": "default-src 'none'; sandbox",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"X-Robots-Tag": "noindex, noimageindex, nofollow, noarchive",
	});
	next();
}

function reserveUpload(req, res, next) {
	if (req.get("Origin") !== PUBLIC_ORIGIN) {
		return res.status(403).json({ error: "Open the store to upload your artwork." });
	}
	if (!req.is(Object.keys(ACCEPTED_TYPES))) {
		return res.status(415).json({ error: "Choose a PNG, JPEG, or WebP image." });
	}
	const now = Date.now();
	if (now >= resetAt) {
		resetAt = now + UPLOAD_WINDOW_MS;
		totalAttempts = 0;
		for (const [address, client] of clients) {
			if (client.active) client.attempts = 0;
			else clients.delete(address);
		}
	}
	const cloudflareAddress = req.get("CF-Connecting-IP");
	const address = cloudflareAddress && isIP(cloudflareAddress) ? cloudflareAddress : req.ip;
	const client = clients.get(address) || { attempts: 0, active: 0 };
	if (totalAttempts >= MAX_UPLOADS_PER_WINDOW || client.attempts >= MAX_UPLOADS_PER_CLIENT) {
		res.set("Retry-After", String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
		return res.status(429).json({ error: "Too many uploads. Please wait a moment and try again." });
	}
	if (activeUploads >= MAX_ACTIVE_UPLOADS || client.active >= MAX_ACTIVE_PER_CLIENT) {
		res.set("Retry-After", "2");
		return res.status(429).json({ error: "Image uploads are busy. Please try again in a moment." });
	}
	clients.set(address, client);
	client.attempts++;
	client.active++;
	totalAttempts++;
	activeUploads++;
	let released = false;
	let processing = false;
	const release = () => {
		if (released) return;
		released = true;
		res.off("finish", release);
		res.off("close", releaseIncomplete);
		client.active--;
		activeUploads--;
	};
	const releaseIncomplete = () => {
		if (!processing) release();
	};
	res.locals.startPodArtworkProcessing = () => {
		processing = true;
		return release;
	};
	res.once("finish", release);
	res.once("close", releaseIncomplete);
	next();
}

const readArtwork = express.raw({ type: Object.keys(ACCEPTED_TYPES), limit: MAX_UPLOAD_BYTES, inflate: false });

router.post("/pod/artwork", privateHeaders, reserveUpload, readArtwork, async (req, res) => {
	const release = res.locals.startPodArtworkProcessing();
	try {
		const type = req.get("Content-Type").split(";")[0].trim().toLowerCase();
		return res.status(201).json(await saveArtwork(req.body, type));
	} catch (error) {
		if (error instanceof PodArtworkError) {
			return res.status(error.status).json({ error: error.message });
		}
		console.error("POD artwork upload failed", error.code || error.name);
		return res.status(503).json({ error: "Image uploads are temporarily unavailable. Try again later." });
	} finally {
		release();
	}
});

router.get("/pod/artwork/:name", privateHeaders, async (req, res, next) => {
	try {
		const file = await getArtworkPath(req.params.name);
		if (!file) return res.sendStatus(404);
		return res.sendFile(file, { acceptRanges: false, cacheControl: false, etag: false, lastModified: false });
	} catch (error) {
		next(error);
	}
});

router.use("/pod/artwork", (error, req, res, next) => {
	if (res.headersSent) return next(error);
	if (error.type === "entity.too.large") {
		return res.status(413).json({ error: "Choose an image under 12 MB." });
	}
	if (error.type === "encoding.unsupported") {
		return res.status(415).json({ error: "Choose a PNG, JPEG, or WebP image." });
	}
	next(error);
});

module.exports = router;
