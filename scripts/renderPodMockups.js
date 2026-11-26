const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const sharp = require("sharp");

const API = "https://api.printify.com/v1";
const IMAGE_HOSTS = new Set([
	"images.printify.com",
	"images-api.printify.com",
	"pfy-prod-image-storage.s3.us-east-2.amazonaws.com",
]);
const OBJECT_ID = /^[a-f0-9]{24}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const POSITION = /^[a-z0-9_-]{1,40}$/;
const MAX_JOBS = 12;
const MAX_UPLOAD = 4_800_000;
const MAX_DOWNLOAD = 12 * 1024 * 1024;
const JOURNAL_NAME = ".printify-mockup-run.json";

function requireCondition(condition, message) {
	if (!condition) throw new Error(message);
}

function positiveId(value) {
	return /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

async function readJson(file) {
	return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

async function boundedBody(response, maxBytes) {
	const length = Number(response.headers.get("content-length"));
	requireCondition(length <= maxBytes, "Printify response exceeded the size limit.");
	const chunks = [];
	let total = 0;
	for await (const chunk of response.body || []) {
		total += chunk.byteLength;
		requireCondition(total <= maxBytes, "Printify response exceeded the size limit.");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function readArtwork(folder, source) {
	requireCondition(typeof source === "string" && source.toLowerCase().endsWith(".png"), "Each job needs a PNG artwork file.");
	const file = await fs.realpath(path.resolve(folder, source));
	const relative = path.relative(folder, file);
	requireCondition(relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), "Artwork must be inside the manifest directory.");
	const stat = await fs.stat(file);
	requireCondition(stat.isFile() && stat.size <= MAX_UPLOAD, "Artwork must be a PNG under 4.8 MB.");
	const bytes = await fs.readFile(file);
	const image = sharp(bytes, { limitInputPixels: 30_000_000 });
	const meta = await image.metadata();
	requireCondition(meta.format === "png" && meta.hasAlpha && meta.width >= 256 && meta.height >= 256, "Artwork needs a transparent PNG at least 256 × 256 pixels.");
	const alpha = (await image.stats()).channels.at(-1);
	requireCondition(alpha.min < 255 && alpha.max > 0, "Artwork must contain both visible artwork and transparent pixels.");
	return { bytes, width: meta.width, height: meta.height, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}

async function preparePlan(source, folder, inspect) {
	requireCondition(positiveId(source?.shopId), "The manifest needs an exact shop ID.");
	requireCondition(Array.isArray(source.jobs) && source.jobs.length > 0 && source.jobs.length <= MAX_JOBS, `Choose 1–${MAX_JOBS} jobs per run.`);
	const keys = new Set();
	const jobs = [];
	for (const job of source.jobs) {
		const { productId, sourceProductId, occasion, designStyle, variantId, position } = job;
		const imagePosition = job.imagePosition || position;
		requireCondition(OBJECT_ID.test(productId) && OBJECT_ID.test(sourceProductId) && positiveId(variantId), "Every job needs the store product, Printify product, and variant IDs.");
		requireCondition(typeof occasion === "string" && typeof designStyle === "string" && typeof position === "string" && typeof imagePosition === "string" &&
			SLUG.test(occasion) && SLUG.test(designStyle) && occasion.length <= 64 && designStyle.length <= 64 && POSITION.test(position) && POSITION.test(imagePosition), "Invalid occasion, design, print position, or camera position.");
		const key = `${productId}/${occasion}/${designStyle}/${Number(variantId)}/${position}`;
		requireCondition(!keys.has(key), `Duplicate mockup key ${key}.`);
		keys.add(key);
		const { x = 0.5, y = 0.5, scale = 1, angle = 0 } = job.placement || {};
		requireCondition([x, y, scale, angle].every(Number.isFinite) && x >= 0 && x <= 1 && y >= 0 && y <= 1 && scale >= 0.05 && scale <= 3 && Number.isInteger(angle) && angle >= 0 && angle <= 359, `Invalid placement for ${key}.`);
		jobs.push({ productId, sourceProductId, occasion, designStyle, variantId: Number(variantId), position, imagePosition, key,
			placement: { x, y, scale, angle }, artwork: inspect ? undefined : await readArtwork(folder, job.artwork) });
	}
	return { shopId: Number(source.shopId), jobs };
}

function makeClient(token, transport = fetch, sleep = wait) {
	return async function request(method, endpoint, payload, allowMissing = false) {
		for (let attempt = 0; ; attempt++) {
			let response;
			try {
				response = await transport(`${API}${endpoint}`, {
					method, redirect: "error", signal: AbortSignal.timeout(20_000),
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "SereneJannat-POD-Mockups/1.0" },
					body: payload ? JSON.stringify(payload) : undefined,
				});
			} catch {
				if (method !== "GET" || attempt >= 2) throw new Error(`Printify ${method} did not receive a confirmed response.`);
				await sleep(1_000 * (attempt + 1));
				continue;
			}
			if (allowMissing && response.status === 404) {
				await response.body?.cancel();
				return null;
			}
			if (response.ok) {
				const body = await boundedBody(response, MAX_DOWNLOAD);
				return body.length ? JSON.parse(body) : null;
			}
			await response.body?.cancel();
			if (method === "GET" && attempt < 2 && [408, 502, 503, 504].includes(response.status)) {
				await sleep(1_000 * (attempt + 1));
				continue;
			}
			throw new Error(`Printify ${method} returned HTTP ${response.status}.`);
		}
	};
}

async function assertShop(api, shopId) {
	requireCondition(String(shopId) === process.env.POD_MOCKUP_SHOP_ID, "The manifest shop must match POD_MOCKUP_SHOP_ID.");
	const shops = await api("GET", "/shops.json");
	requireCondition(shops?.some((shop) => Number(shop.id) === shopId), "The Printify token does not have the designated shop.");
}

async function verifySource(api, shopId, job, cache) {
	if (!cache.has(job.sourceProductId)) {
		cache.set(job.sourceProductId, await api("GET", `/shops/${shopId}/products/${job.sourceProductId}.json`));
	}
	const source = cache.get(job.sourceProductId);
	requireCondition(source?.id === job.sourceProductId && Number(source.shop_id) === shopId && positiveId(source.blueprint_id) && positiveId(source.print_provider_id), `The source product is not in the designated Printify shop for ${job.key}.`);
	const variant = source.variants?.find((entry) => Number(entry.id) === job.variantId && entry.is_enabled === true && entry.is_available !== false);
	requireCondition(variant && Number.isSafeInteger(Number(variant.price)) && Number(variant.price) > 0, `No enabled, available source variant for ${job.key}.`);
	const providerKey = `${source.blueprint_id}/${source.print_provider_id}`;
	if (!cache.has(providerKey)) {
		cache.set(providerKey, await api("GET", `/catalog/blueprints/${source.blueprint_id}/print_providers/${source.print_provider_id}/variants.json`));
	}
	const catalogVariant = cache.get(providerKey)?.variants?.find((entry) => Number(entry.id) === job.variantId);
	const printFrames = (catalogVariant?.placeholders || []).filter((part) =>
		typeof part.position === "string" && positiveId(part.width) && positiveId(part.height)
	).map(({ position, width, height }) => ({ position, width, height }));
	const printFrame = printFrames.find((part) => part.position === job.position);
	requireCondition(positiveId(printFrame?.width) && positiveId(printFrame?.height), `No matching provider print area for ${job.key}.`);
	if (job.artwork) {
		const ratio = (job.artwork.width / job.artwork.height) / (printFrame.width / printFrame.height);
		requireCondition(Math.abs(ratio - 1) <= 0.025, `Artwork must use the ${printFrame.width} × ${printFrame.height} provider frame for ${job.key}.`);
	}
	return { blueprintId: Number(source.blueprint_id), providerId: Number(source.print_provider_id), variantPrice: Number(variant.price),
		variantTitle: variant.title, printWidth: printFrame.width, printHeight: printFrame.height, printFrames };
}

function isOwnedDraft(draft, entry, shopId) {
	return OBJECT_ID.test(draft?.id) && Number(draft.shop_id) === shopId && draft.id !== entry.sourceProductId &&
		draft.title === entry.title && draft.description === entry.description && draft.visible === false &&
		draft.is_locked === false && !draft.external?.id && !draft.external?.handle;
}

async function writeJson(folder, filename, data) {
	const file = path.join(folder, filename);
	const temporary = `${file}.${process.pid}.tmp`;
	await fs.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(temporary, file);
}

async function deleteOwnedDraft(api, shopId, entry) {
	const endpoint = `/shops/${shopId}/products/${entry.draftId}.json`;
	const draft = await api("GET", endpoint, undefined, true);
	if (!draft) return;
	requireCondition(draft.id === entry.draftId && isOwnedDraft(draft, entry, shopId), "Cleanup refused because the product no longer matches this run's unpublished draft.");
	await api("DELETE", endpoint, undefined, true);
	const remaining = await api("GET", endpoint, undefined, true);
	requireCondition(!remaining, "Printify did not yet confirm draft deletion. Use --recover with this run's output directory.");
}

async function recoverDrafts(api, output, journal) {
	const shopId = journal.shopId;
	requireCondition(positiveId(shopId) && /^[a-f0-9]{32}$/.test(journal.runId) && Array.isArray(journal.entries) && journal.entries.length <= MAX_JOBS, "Invalid recovery journal.");
	await assertShop(api, shopId);
	for (const [index, entry] of journal.entries.entries()) {
		const marker = `${journal.runId}-${index + 1}`;
		requireCondition(entry.title === `Serene Mockup ${marker}` && entry.description === `Temporary unpublished Serene Jannat proof ${marker}.` && OBJECT_ID.test(entry.sourceProductId), "Invalid recovery record.");
		if (!entry.createAttempted || entry.cleaned) continue;
		if (!entry.draftId) {
			const matches = [];
			for (let page = 1; page <= 10; page++) {
				const result = await api("GET", `/shops/${shopId}/products.json?limit=50&page=${page}`);
				matches.push(...(result?.data || []).filter((product) => product.title === entry.title));
				if (!result?.next_page_url) break;
			}
			requireCondition(matches.length === 1 && OBJECT_ID.test(matches[0]?.id), "No unique draft could be matched. The uncertain creation remains recorded for manual review.");
			entry.draftId = matches[0].id;
			await writeJson(output, JOURNAL_NAME, journal);
		}
		requireCondition(OBJECT_ID.test(entry.draftId), "Invalid draft ID in recovery journal.");
		await deleteOwnedDraft(api, shopId, entry);
		entry.cleaned = true;
		await writeJson(output, JOURNAL_NAME, journal);
	}
}

function getImageUrl(value, entry, redirected) {
	const url = new URL(value);
	requireCondition(IMAGE_HOSTS.has(url.hostname) && url.protocol === "https:" && !url.port && !url.username && !url.password, "Printify returned a mockup outside its known HTTPS image hosts.");
	requireCondition(redirected || url.pathname.split("/")[1] === "mockup" && url.pathname.split("/")[2] === entry.draftId, "Mockup path does not belong to the newly created draft.");
	return url;
}

async function downloadMockup(image, entry, transport) {
	let url = getImageUrl(image.src, entry, false);
	for (let hop = 0; hop < 3; hop++) {
		const response = await transport(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
		if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
			await response.body?.cancel();
			url = getImageUrl(new URL(response.headers.get("location"), url), entry, true);
			continue;
		}
		if ([202, 404, 408, 423, 425, 502, 503, 504].includes(response.status)) {
			await response.body?.cancel();
			return null;
		}
		requireCondition(response.ok && /^image\/(jpeg|png|webp)(?:;|$)/i.test(response.headers.get("content-type") || ""), `Mockup download returned HTTP ${response.status} or a non-image payload.`);
		const bytes = await boundedBody(response, MAX_DOWNLOAD);
		const raster = sharp(bytes, { limitInputPixels: 24_000_000, failOn: "warning" });
		const meta = await raster.metadata();
		requireCondition(["jpeg", "png", "webp"].includes(meta.format) && meta.width >= 500 && meta.height >= 500 && (meta.pages || 1) === 1, "Printify mockup is not a valid still image of at least 500 × 500 pixels.");
		const result = await raster.rotate().resize({ width: 1440, height: 1440, fit: "inside", withoutEnlargement: true }).webp({ quality: 87 }).toBuffer({ resolveWithObject: true });
		requireCondition(result.info.width >= 500 && result.info.height >= 500, "The resized mockup does not meet 500 × 500 pixels.");
		return result;
	}
	throw new Error("Mockup download exceeded the redirect limit.");
}

async function renderJob({ api, output, journal, job, checked, transport, sleep }) {
	const shopId = journal.shopId;
	const marker = `${journal.runId}-${journal.entries.length + 1}`;
	const entry = { key: job.key, sourceProductId: job.sourceProductId, title: `Serene Mockup ${marker}`,
		description: `Temporary unpublished Serene Jannat proof ${marker}.` };
	journal.entries.push(entry);
	await writeJson(output, JOURNAL_NAME, journal);
	const upload = await api("POST", "/uploads/images.json", { file_name: `serene-mockup-${marker}.png`, contents: job.artwork.bytes.toString("base64") });
	requireCondition(OBJECT_ID.test(upload?.id), "Printify did not confirm its artwork upload ID.");
	entry.uploadId = upload.id;
	entry.createAttempted = true;
	await writeJson(output, JOURNAL_NAME, journal);
	try {
		const draft = await api("POST", `/shops/${shopId}/products.json`, {
			title: entry.title, description: entry.description, visible: false,
			blueprint_id: checked.blueprintId, print_provider_id: checked.providerId,
			variants: [{ id: job.variantId, price: checked.variantPrice, is_enabled: true, is_default: true }],
			print_areas: [{ variant_ids: [job.variantId], placeholders: [{ position: job.position,
				images: [{ id: upload.id, ...job.placement }] }] }],
		});
		requireCondition(OBJECT_ID.test(draft?.id) && draft.id !== job.sourceProductId, "Printify did not return a new draft ID; use --recover after checking the journal.");
		entry.draftId = draft.id;
		await writeJson(output, JOURNAL_NAME, journal);
		for (const delay of [0, 1_000, 2_000, 4_000, 8_000, 10_000]) {
			if (delay) await sleep(delay);
			const current = await api("GET", `/shops/${shopId}/products/${entry.draftId}.json`);
			requireCondition(current?.id === entry.draftId && isOwnedDraft(current, entry, shopId), "Printify did not return the expected unpublished draft.");
			const includesArtwork = current.print_areas?.some((area) =>
				area.variant_ids?.some((id) => Number(id) === job.variantId) && area.placeholders?.some((placeholder) =>
					placeholder.position === job.position && placeholder.images?.some((image) => image.id === upload.id)
				)
			);
			requireCondition(includesArtwork, "The uploaded artwork was not returned in the expected print area.");
			const chosen = current.images?.filter((image) => image.src && image.variant_ids?.some((id) => Number(id) === job.variantId) && image.position === job.imagePosition)
				.sort((a, b) => Number(b.is_default) - Number(a.is_default))[0];
			if (!chosen) continue;
			const image = await downloadMockup(chosen, entry, transport);
			if (!image) continue;
			const { data, info } = image;
			const filename = `${job.key}.webp`;
			const destination = path.join(output, filename);
			await fs.mkdir(path.dirname(destination), { recursive: true });
			await fs.writeFile(destination, data, { flag: "wx" });
			entry.asset = { key: job.key, productId: job.productId, sourceProductId: job.sourceProductId, occasion: job.occasion,
				designStyle: job.designStyle, variantId: job.variantId, position: job.position, imagePosition: chosen.position, filename,
				width: info.width, height: info.height, provider: "printify", providerVerified: true,
				artworkSha256: job.artwork.sha256, ...checked };
			await writeJson(output, JOURNAL_NAME, journal);
			return entry.asset;
		}
		throw new Error(`Printify did not make the selected variant view available for ${job.key}.`);
	} finally {
		if (entry.draftId) {
			await deleteOwnedDraft(api, shopId, entry);
			entry.cleaned = true;
			await writeJson(output, JOURNAL_NAME, journal);
		}
	}
}

async function run({ manifest, output, mode = "dry-run", transport = fetch, sleep = wait }) {
	requireCondition(["dry-run", "inspect", "apply", "recover"].includes(mode), "Unknown mockup operation.");
	const target = output ? path.resolve(output) : null;
	const token = process.env.DESIGN_PRINTIFY_TOKEN || process.env.PRINTIFY_TOKEN;
	if (mode === "recover") {
		requireCondition(target && token, "Recovery needs an output directory and Printify token.");
		const journal = await readJson(path.join(target, JOURNAL_NAME));
		await recoverDrafts(makeClient(token, transport, sleep), target, journal);
		return { mode, cleaned: journal.entries.filter((entry) => entry.cleaned).length };
	}
	requireCondition(manifest, "Provide --manifest <file>.");
	const manifestPath = await fs.realpath(manifest);
	const plan = await preparePlan(await readJson(manifestPath), path.dirname(manifestPath), mode === "inspect");
	if (mode === "dry-run") {
		return { mode, jobs: plan.jobs.map(({ key, artwork }) => ({ key, width: artwork.width, height: artwork.height, artworkSha256: artwork.sha256 })) };
	}
	requireCondition(token, "A Printify token is required for provider access.");
	const api = makeClient(token, transport, sleep);
	await assertShop(api, plan.shopId);
	const cache = new Map();
	const verified = [];
	for (const job of plan.jobs) {
		try {
			verified.push(await verifySource(api, plan.shopId, job, cache));
		} catch (error) {
			if (mode !== "inspect" || /HTTP (401|402|403|429)\b/.test(error.message)) throw error;
			verified.push({ error: error.message });
		}
	}
	if (mode === "inspect") return { mode, jobs: plan.jobs.map(({ key }, index) => ({ key, ...verified[index] })) };

	requireCondition(target, "Generation needs an empty --output directory.");
	await fs.mkdir(target, { recursive: true, mode: 0o700 });
	requireCondition((await fs.readdir(target)).length === 0, "Choose a new empty output directory; existing output is preserved.");
	const journal = { runId: crypto.randomBytes(16).toString("hex"), shopId: plan.shopId, entries: [] };
	await fs.writeFile(path.join(target, JOURNAL_NAME), JSON.stringify(journal), { flag: "wx", mode: 0o600 });
	const images = [];
	for (const [index, job] of plan.jobs.entries()) {
		images.push(await renderJob({ api, output: target, journal, job, checked: verified[index], transport, sleep }));
		await writeJson(target, "mockups.json", { images });
	}
	return { mode, images, cleaned: journal.entries.filter((entry) => entry.cleaned).length };
}

function parseArguments(args) {
	const result = { mode: "dry-run" };
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (["--apply", "--recover", "--inspect"].includes(arg)) {
			requireCondition(result.mode === "dry-run", "Choose only one operation.");
			result.mode = arg.slice(2);
		} else if (["--manifest", "--output"].includes(arg) && args[index + 1] && !args[index + 1].startsWith("--")) {
			result[arg.slice(2)] = args[++index];
		} else throw new Error(`Invalid argument ${arg}.`);
	}
	return result;
}

if (require.main === module) {
	if (process.argv.includes("--help")) {
		console.log([
			"Validate artwork locally: node scripts/renderPodMockups.js --manifest plan.json",
			"Read Printify variant and print dimensions: node scripts/renderPodMockups.js --inspect --manifest plan.json",
			"Render and remove the newly created draft: node scripts/renderPodMockups.js --apply --manifest plan.json --output new-output",
			"Recover known drafts from a prior run: node scripts/renderPodMockups.js --recover --output existing-output",
			"Provider operations require POD_MOCKUP_SHOP_ID to match the plan's shopId.",
		].join("\n"));
	} else {
		require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
		Promise.resolve().then(() => run(parseArguments(process.argv.slice(2))))
			.then((result) => console.log(JSON.stringify(result, null, 2)))
			.catch((error) => {
				console.error(error.message || "Mockup rendering failed.");
				process.exitCode = 1;
			});
	}
}

module.exports = { run };
