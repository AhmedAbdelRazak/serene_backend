const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const sharp = require("sharp");
const { run } = require("../scripts/renderPodMockups");

const SHOP = 8765432;
const PRODUCT = "1".repeat(24);
const SOURCE = "2".repeat(24);
const DRAFT = "3".repeat(24);
const UPLOAD = "4".repeat(24);
const JOB = { productId: PRODUCT, sourceProductId: SOURCE, occasion: "baby-shower", designStyle: "signature", variantId: 89, position: "front", artwork: "design.png" };

async function fixture(t, config = {}) {
	const parent = await fs.realpath(os.tmpdir());
	const folder = await fs.realpath(await fs.mkdtemp(path.join(parent, "serene-mockup-test-")));
	assert.equal(path.dirname(folder), parent);
	t.after(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }));
	const manifest = path.join(folder, "plan.json");
	const output = path.join(folder, "output");
	await fs.writeFile(manifest, JSON.stringify({ shopId: SHOP, jobs: [JOB] }));
	await sharp({ create: { width: 640, height: 720, channels: 4, background: "#ffffff00" } })
		.composite([{ input: Buffer.from('<svg width="60" height="60"><circle cx="30" cy="30" r="24" fill="#663344"/></svg>') }])
		.png().toFile(path.join(folder, JOB.artwork));
	const mockup = await sharp({ create: { width: 600, height: 600, channels: 3, background: "#89977f" } }).jpeg().toBuffer();
	const calls = [];
	let draft;
	let downloaded = false;
	let downloadAttempt = 0;
	const sleep = async () => {};
	const transport = async (target, options) => {
		const url = new URL(target);
		const { method = "GET", body } = options;
		const operation = `${method} ${url.pathname}`;
		calls.push(operation);
		if (url.hostname === "images.printify.com") {
			assert.equal(url.pathname, `/mockup/${DRAFT}/${JOB.variantId}/1/lifestyle.jpg`);
			assert.equal(options.headers, undefined);
			if (!downloadAttempt++) return new Response(null, { status: 404 });
			downloaded = true;
			return new Response(mockup, { headers: { "content-type": "image/jpeg" } });
		}
		assert.equal(url.hostname, "api.printify.com");
		if (operation === "GET /v1/shops.json") return Response.json([{ id: SHOP }]);
		if (operation === `GET /v1/shops/${SHOP}/products/${SOURCE}.json`) {
			if (config.sourceMissing) return new Response(null, { status: 404 });
			return Response.json({ id: SOURCE, shop_id: SHOP, blueprint_id: 3, print_provider_id: 7,
				variants: [{ id: JOB.variantId, price: 2500, is_enabled: true, is_available: true, title: "Ivory / S" }] });
		}
		if (operation === "GET /v1/catalog/blueprints/3/print_providers/7/variants.json") {
			return Response.json({ variants: [{ id: JOB.variantId, placeholders: [{ position: "front", width: 3200, height: 3600 }] }] });
		}
		if (operation === "POST /v1/uploads/images.json") {
			assert.ok(JSON.parse(body).contents);
			return Response.json({ id: UPLOAD });
		}
		if (operation === `POST /v1/shops/${SHOP}/products.json`) {
			const { title, description, visible, variants, print_areas } = JSON.parse(body);
			assert.equal(visible, false);
			assert.deepEqual(variants.map((variant) => variant.id), [JOB.variantId]);
			assert.equal(print_areas[0].placeholders[0].images[0].id, UPLOAD);
			draft = { id: DRAFT, shop_id: SHOP, title, description, visible, is_locked: false, print_areas,
				images: [{ position: "front", variant_ids: [JOB.variantId], is_default: true,
					src: `https://images.printify.com/mockup/${DRAFT}/${JOB.variantId}/1/lifestyle.jpg` }] };
			if (config.ambiguousCreate) return new Response(null, { status: 503 });
			return Response.json(draft);
		}
		if (operation === `GET /v1/shops/${SHOP}/products.json`) return Response.json({ data: draft ? [draft] : [] });
		if (operation === `GET /v1/shops/${SHOP}/products/${DRAFT}.json`) {
			if (draft && config.publishedDraft) return Response.json({ ...draft, external: { id: "existing-listing" } });
			return draft ? Response.json(draft) : new Response(null, { status: 404 });
		}
		if (operation === `DELETE /v1/shops/${SHOP}/products/${DRAFT}.json`) {
			assert.ok(downloaded || config.ambiguousCreate);
			draft = null;
			return new Response(null, { status: 204 });
		}
		throw new Error(`Unexpected provider call ${operation}`);
	};
	return { manifest, output, transport, sleep, calls };
}

test("operator job downloads a verified variant image and removes only its exact draft", async (t) => {
	process.env.POD_MOCKUP_SHOP_ID = String(SHOP);
	process.env.DESIGN_PRINTIFY_TOKEN = "offline-test-token";
	const settings = await fixture(t);
	const dry = await run(settings);
	assert.equal(dry.jobs.length, 1);
	assert.deepEqual(settings.calls, []);
	const inspected = await run({ ...settings, mode: "inspect" });
	assert.equal(inspected.jobs[0].printWidth, 3200);
	assert.ok(settings.calls.every((operation) => operation.startsWith("GET ")));

	const receipt = await run({ ...settings, mode: "apply" });
	assert.equal(receipt.cleaned, 1);
	assert.equal(receipt.images[0].providerVerified, true);
	assert.equal(receipt.images[0].variantId, JOB.variantId);
	const image = await fs.readFile(path.join(settings.output, receipt.images[0].filename));
	assert.equal((await sharp(image).metadata()).format, "webp");
	assert.equal(settings.calls.filter((operation) => operation.startsWith("DELETE")).length, 1);
});

test("source failure produces no uploads or temporary products", async (t) => {
	const settings = await fixture(t, { sourceMissing: true });
	await assert.rejects(run({ ...settings, mode: "apply" }), /HTTP 404/);
	assert.ok(settings.calls.every((operation) => operation.startsWith("GET ")));
});

test("ambiguous create is never repeated and its exact draft can be recovered", async (t) => {
	const settings = await fixture(t, { ambiguousCreate: true });
	await assert.rejects(run({ ...settings, mode: "apply" }), /HTTP 503/);
	assert.equal(settings.calls.filter((operation) => operation === `POST /v1/shops/${SHOP}/products.json`).length, 1);
	assert.equal((await run({ ...settings, mode: "recover" })).cleaned, 1);
});

test("cleanup refuses to delete a product with a sales-channel listing", async (t) => {
	const settings = await fixture(t, { publishedDraft: true });
	await assert.rejects(run({ ...settings, mode: "apply" }), /Cleanup refused/);
	assert.ok(!settings.calls.some((operation) => operation.startsWith("DELETE")));
});
