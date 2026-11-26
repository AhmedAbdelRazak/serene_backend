const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_INPUT_PIXELS = 30_000_000;
const MAX_IMAGE_EDGE = 8000;
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_STORAGE_BYTES = 16 * 1024 * 1024 * 1024;
const PUBLIC_ORIGIN = new URL(
	process.env.POD_ARTWORK_PUBLIC_ORIGIN || "https://serenejannat.com",
).origin;
const STORAGE_DIRECTORY = path.resolve(
	process.env.POD_ARTWORK_DIR || path.join(__dirname, "..", "..", ".serene-pod-artwork"),
);
const configuredStorageBytes = Number(process.env.POD_ARTWORK_MAX_STORAGE_BYTES);
const MAX_STORAGE_BYTES = Number.isSafeInteger(configuredStorageBytes) && configuredStorageBytes > 0
	? configuredStorageBytes
	: DEFAULT_STORAGE_BYTES;
const ARTWORK_NAME = /^[a-f0-9]{48}\.(png|jpg)$/;
const ACCEPTED_TYPES = {
	"image/png": "png",
	"image/jpeg": "jpeg",
	"image/webp": "webp",
};

let storageBytes;
let storageReady;

class PodArtworkError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

async function validateStorageDirectory() {
	const directory = await fs.lstat(STORAGE_DIRECTORY);
	if (!directory.isDirectory() || (process.platform !== "win32" && (directory.mode & 0o077))) {
		throw new Error("POD artwork storage must be a private directory");
	}
}

async function initializeStorage() {
	await fs.mkdir(STORAGE_DIRECTORY, { recursive: true, mode: 0o700 });
	await validateStorageDirectory();

	let total = 0;
	const entries = await fs.opendir(STORAGE_DIRECTORY);
	for await (const entry of entries) {
		if (entry.isFile() && ARTWORK_NAME.test(entry.name)) {
			total += (await fs.stat(path.join(STORAGE_DIRECTORY, entry.name))).size;
		}
	}
	storageBytes = total;
}

async function getStorageReady() {
	storageReady ||= initializeStorage().catch((error) => {
		storageReady = undefined;
		throw error;
	});
	return storageReady;
}

function matchesImageSignature(buffer, format) {
	if (format === "png") {
		return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	}
	if (format === "jpeg") {
		return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
	}
	return format === "webp" && buffer.toString("ascii", 0, 4) === "RIFF" &&
		buffer.toString("ascii", 8, 12) === "WEBP";
}

async function normalizeArtwork(buffer, contentType) {
	if (!Buffer.isBuffer(buffer) || !buffer.length) {
		throw new PodArtworkError(400, "Choose an image to upload.");
	}
	if (buffer.length > MAX_UPLOAD_BYTES) {
		throw new PodArtworkError(413, "Choose an image under 12 MB.");
	}
	const format = ACCEPTED_TYPES[contentType];
	if (!format || !matchesImageSignature(buffer, format)) {
		throw new PodArtworkError(415, "Choose a PNG, JPEG, or WebP image.");
	}
	try {
		const image = sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "warning" });
		const { width, height, pages, hasAlpha, format: decodedFormat } = await image.metadata();
		if (decodedFormat !== format || !width || !height || (pages || 1) > 1) {
			throw new PodArtworkError(422, "Choose a single, valid image.");
		}
		if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_INPUT_PIXELS) {
			throw new PodArtworkError(413, "This image is too large to prepare. Choose a smaller copy.");
		}
		const isPng = format === "png" || hasAlpha;
		const encoded = isPng
			? image.rotate().png({ compressionLevel: 6 })
			: image.rotate().jpeg({ quality: 92, chromaSubsampling: "4:4:4" });
		const data = await encoded.toBuffer();
		if (data.length > MAX_UPLOAD_BYTES) {
			throw new PodArtworkError(413, "This image is too large to prepare. Choose a smaller copy.");
		}
		return { data, extension: isPng ? "png" : "jpg" };
	} catch (error) {
		if (error instanceof PodArtworkError) throw error;
		throw new PodArtworkError(422, "This image could not be opened. Choose a different photo or artwork.");
	}
}

async function saveArtwork(buffer, contentType) {
	const { data, extension } = await normalizeArtwork(buffer, contentType);
	await getStorageReady();
	const { bavail, bsize } = await fs.statfs(STORAGE_DIRECTORY);
	if (storageBytes + data.length > MAX_STORAGE_BYTES || bavail * bsize < MIN_FREE_BYTES + data.length) {
		throw new PodArtworkError(503, "Image uploads are temporarily unavailable. Try again later.");
	}

	const name = `${crypto.randomBytes(24).toString("hex")}.${extension}`;
	const temporaryPath = path.join(STORAGE_DIRECTORY, `${name}.tmp`);
	storageBytes += data.length;
	try {
		await fs.writeFile(temporaryPath, data, { flag: "wx", mode: 0o600 });
		await fs.rename(temporaryPath, path.join(STORAGE_DIRECTORY, name));
	} catch (error) {
		storageBytes -= data.length;
		await fs.unlink(temporaryPath).catch(() => {});
		throw error;
	}
	return {
		public_id: `pod-artwork/${name}`,
		url: `${PUBLIC_ORIGIN}/api/pod/artwork/${name}`,
	};
}

async function getArtworkPath(name) {
	if (!ARTWORK_NAME.test(name)) return null;
	const file = path.join(STORAGE_DIRECTORY, name);
	try {
		await validateStorageDirectory();
		return (await fs.lstat(file)).isFile() ? file : null;
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

module.exports = {
	ACCEPTED_TYPES,
	MAX_UPLOAD_BYTES,
	PUBLIC_ORIGIN,
	PodArtworkError,
	getArtworkPath,
	saveArtwork,
};
