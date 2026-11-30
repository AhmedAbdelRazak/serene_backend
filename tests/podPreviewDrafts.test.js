const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const axios = require("axios");
const { createPodPreviewDraftRegistry, deleteOwnedPreviewDraft } = require("../services/podPreviewDrafts");
const { previewCustomPrintifyDesign, deletePreviewCustomPrintifyDesign } = require("../controllers/printify");

const draftId = "62a3c034be2bb34e213486ba";
const unrelatedId = "62a3c034be2bb34e213486bb";
const shopId = 900001;
const exactUrl = `https://api.printify.com/v1/shops/${shopId}/products/${draftId}.json`;
const fixtureToken = "unit-test-printify-credential";
const previewRequest = {
	headers: {},
	body: {
		blueprint_id: 1464, print_provider_id: 10, variant_id: 101409,
		bare_design_image_url: "https://serenejannat.com/assets/fixture.png",
		title: "Fixture tote", preferred_position: "front",
	},
};

function response() {
	return Object.assign(new EventEmitter(), {
		statusCode: 200,
		writableFinished: false,
		status(statusCode) { this.statusCode = statusCode; return this; },
		json(body) { this.body = body; this.writableFinished = true; this.emit("finish"); return this; },
	});
}

test("only registered draft IDs in their exact shop are eligible and duplicate requests coalesce", async () => {
	const removed = [];
	const registry = createPodPreviewDraftRegistry({
		capacity: 1,
		removeDraft: async ({ id, shopId }) => {
			removed.push({ id, shopId });
			return { deleted: true, shopId };
		},
	});
	const reservation = registry.reserve();
	assert.ok(reservation);
	assert.equal(registry.reserve(), null);
	assert.equal(await registry.cleanup(unrelatedId, shopId), null);
	assert.equal(registry.register(reservation, { id: draftId, shopId, description: "Owned preview", token: fixtureToken }), true);
	assert.equal(registry.reserve(), null);
	assert.equal(await registry.cleanup(draftId, shopId + 1), null);
	assert.equal(await registry.cleanup(unrelatedId), null);
	const [first, second] = await Promise.all([registry.cleanup(draftId, shopId), registry.cleanup(draftId)]);
	assert.deepEqual(first, second);
	assert.deepEqual(removed, [{ id: draftId, shopId: String(shopId) }]);
	assert.equal(await registry.cleanup(draftId, shopId), null);
	const released = registry.reserve();
	assert.ok(released);
	registry.release(released);
});

test("expiry cleans the exact registered draft and frees its capacity", async () => {
	let expire;
	let expiredDraft;
	const registry = createPodPreviewDraftRegistry({
		capacity: 1,
		schedule(callback) { expire = callback; },
		cancelTimer() {},
		removeDraft: async (draft) => { expiredDraft = draft; return { deleted: true }; },
	});
	const reservation = registry.reserve();
	registry.register(reservation, { id: draftId, shopId, description: "Owned preview", token: fixtureToken });
	assert.equal(registry.reserve(), null);
	expire();
	await new Promise(setImmediate);
	assert.equal(expiredDraft.id, draftId);
	assert.equal(expiredDraft.shopId, String(shopId));
	assert.ok(registry.reserve());
});

test("a preview repurposed or associated with an external listing is preserved", async () => {
	const draft = { id: draftId, shopId: String(shopId), description: "Owned preview", token: fixtureToken };
	for (const modified of [{ visible: true }, { description: "Changed" }, { external: { id: "listing" } }, { shop_id: shopId + 1 }]) {
		const calls = [];
		const result = await deleteOwnedPreviewDraft(draft, {
			get: async (url) => {
				calls.push(url);
				return { data: { id: draftId, shop_id: shopId, description: draft.description, visible: false, is_locked: false, ...modified } };
			},
			delete: async () => assert.fail("A changed or listed product must never be deleted."),
		});
		assert.deepEqual(calls, [exactUrl]);
		assert.equal(result.changed, true);
	}
});

test("public cleanup refuses an unregistered product without contacting Printify", async (t) => {
	t.mock.method(axios, "get", async () => assert.fail("No provider read is needed."));
	t.mock.method(axios, "delete", async () => assert.fail("An unregistered product must never be deleted."));
	const res = response();
	await deletePreviewCustomPrintifyDesign({ params: { previewProductId: unrelatedId }, body: { shop_id: shopId } }, res);
	assert.equal(res.statusCode, 404);
});

function mockPreviewProvider(t, { deferCreate = false } = {}) {
	const previous = process.env.PRINTIFY_API_TOKEN;
	process.env.PRINTIFY_API_TOKEN = fixtureToken;
	t.after(() => { if (previous === undefined) delete process.env.PRINTIFY_API_TOKEN; else process.env.PRINTIFY_API_TOKEN = previous; });
	t.mock.method(console, "log", () => {});
	const deleted = [];
	let draftPayload;
	let resolveCreate;
	let notifyCreating;
	const creating = new Promise((resolve) => { notifyCreating = resolve; });
	t.mock.method(axios, "get", async (url) => {
		if (url === "https://api.printify.com/v1/shops.json") return { data: [{ id: shopId }, { id: shopId + 1 }] };
		assert.equal(url, exactUrl);
		return { data: {
			id: draftId, shop_id: shopId, description: draftPayload.description, visible: false, is_locked: false,
			images: ["front", "angled", "back"].map((view) => ({ src: `https://images.printify.com/${view}.jpg`, position: view })),
		} };
	});
	t.mock.method(axios, "post", async (url, body) => {
		if (url.includes("/uploads/")) return { data: { id: "fixture-print-artwork" } };
		assert.equal(url, `https://api.printify.com/v1/shops/${shopId}/products.json`);
		draftPayload = body;
		assert.equal(body.visible, false);
		if (!deferCreate) return { data: { id: draftId } };
		const response = new Promise((resolve) => { resolveCreate = resolve; });
		notifyCreating();
		return response;
	});
	t.mock.method(axios, "delete", async (url) => deleted.push(url));
	return { deleted, creating, finishCreate: () => resolveCreate({ data: { id: draftId } }) };
}

test("a successful preview is retained until a matching shopper cleanup request", async (t) => {
	const { deleted } = mockPreviewProvider(t);
	const res = response();
	await previewCustomPrintifyDesign(previewRequest, res);
	assert.equal(res.body.preview_product_id, draftId);
	assert.equal(res.body.shop_id, shopId);
	assert.equal(res.body.preview_images.length, 3);
	res.emit("close");
	assert.deepEqual(deleted, []);
	const wrongShop = response();
	await deletePreviewCustomPrintifyDesign({ params: { previewProductId: draftId }, body: { shop_id: shopId + 1 } }, wrongShop);
	assert.equal(wrongShop.statusCode, 404);
	assert.deepEqual(deleted, []);
	const cleanup = response();
	await deletePreviewCustomPrintifyDesign({ params: { previewProductId: draftId }, body: { shop_id: shopId } }, cleanup);
	assert.equal(cleanup.body.deleted, true);
	assert.deepEqual(deleted, [exactUrl]);
});

test("a disconnect while Printify creates a draft cleans only that draft once", async (t) => {
	const { deleted, creating, finishCreate } = mockPreviewProvider(t, { deferCreate: true });
	const res = response();
	const job = previewCustomPrintifyDesign(previewRequest, res);
	await creating;
	res.emit("close");
	finishCreate();
	await job;
	assert.deepEqual(deleted, [exactUrl]);
	assert.equal(res.body, undefined);
});
