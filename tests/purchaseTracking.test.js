const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");
const { triggerFacebookConversionAPI } = require("../controllers/facebookpixel");
const Product = require("../models/product");
const PurchaseConversion = require("../models/purchaseConversion");
const { buildScopedFeedIdentifier, getCatalogItemId } = require("../services/purchaseCatalog");
const { buildConfirmedPurchase, trackConfirmedPurchase } = require("../services/purchaseTracking");
const {
	buildMetaEvent, getGaSettings, getMetaSettings, getRequestTrackingContext, normalizeTrackingContext,
	sendGaPurchase, sendMetaEvent, verifyRelaySignature,
} = require("../services/trackingPayloads");

test("only a fresh signature for the exact relay JSON is valid", () => {
	const now = 1_795_718_000_000;
	const timestamp = String(now / 1000);
	const body = JSON.stringify({ eventName: "AddToCart", value: 12 });
	const secret = "fixture-shared-secret-at-least-thirty-two-characters";
	const signature = crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
	const input = { timestamp, body, secret, signature, now };
	assert.equal(verifyRelaySignature(input), true);
	assert.equal(verifyRelaySignature({ ...input, body: body.replace("12", "13") }), false);
	assert.equal(verifyRelaySignature({ ...input, now: now + 91_000 }), false);
	assert.equal(verifyRelaySignature({ ...input, signature: "invalid" }), false);
});

test("Meta relay validates events and preserves quantities without browser-supplied PII", () => {
	const request = {
		eventName: "AddToCart", eventId: "add-1", value: 32.4, currency: "USD",
		eventSourceUrl: "https://www.serenejannat.com/cart?secret=1#anything",
		contents: [{ id: "sku-1", quantity: 2, item_price: 16.2 }, { id: "sku-1", quantity: 1 }],
		fbp: "fb.1.1795718000000.123456789", clientUserAgent: "BrowserFixture/1.0", clientIpAddress: "192.0.2.1",
		email: "browser@example.test", phone: "+12025550103",
	};
	const event = buildMetaEvent(request);
	assert.equal(event.event_source_url, "https://serenejannat.com/cart");
	assert.deepEqual(event.custom_data, {
		value: 32.4, currency: "USD", content_type: "product", content_ids: ["sku-1"], contents: request.contents, num_items: 3,
	});
	assert.equal(event.user_data.em, undefined);
	assert.equal(event.user_data.ph, undefined);
	assert.equal(buildMetaEvent({ ...request, eventName: "Purchase" }), null);
	assert.equal(buildMetaEvent({ ...request, eventName: "Unknown" }), null);
	assert.equal(buildMetaEvent({ ...request, currency: "USDT" }), null);
});

test("production delivery requires aligned pixel IDs and independently configured GA4", async () => {
	const env = { FACEBOOK_PIXEL_ID: "12345", FACEBOOK_TOKEN: "fixture-token" };
	assert.equal(getMetaSettings(env), null);
	assert.equal(getMetaSettings({ ...env, META_CAPI_BROWSER_PIXEL_ID: "12346" }), null);
	assert.equal(getMetaSettings({ ...env, META_CAPI_BROWSER_PIXEL_ID: "12345", META_GRAPH_API_VERSION: "v16.0" }), null);
	const metaSettings = getMetaSettings({ ...env, META_CAPI_BROWSER_PIXEL_ID: "12345" });
	assert.equal(metaSettings.version, "v25.0");
	assert.equal(getGaSettings({ GA4_MEASUREMENT_ID: "G-FIXTURE" }), null);
	const observed = [];
	const transport = async (url, options) => {
		observed.push({ url: String(url), body: JSON.parse(options.body), headers: options.headers });
		return new Response(JSON.stringify({ events_received: 1 }));
	};
	const purchase = { transactionId: "purchase-paypal-123", currency: "USD", value: 20, items: [{ item_id: "sku-1", quantity: 2 }] };
	const context = normalizeTrackingContext({ analyticsConsent: true, gaClientId: "125.326", gaSessionId: "1795718000" });
	const settings = getGaSettings({ GA4_MEASUREMENT_ID: "G-FIXTURE", GA4_API_SECRET: "fixture-api-secret" });
	assert.equal(await sendMetaEvent({ event_name: "AddToCart" }, metaSettings, transport), true);
	assert.equal(await sendGaPurchase(purchase, context, 1_795_718_000_000, settings, transport), true);
	assert.equal(observed[0].url, "https://graph.facebook.com/v25.0/12345/events");
	assert.equal(observed[0].headers.Authorization, "Bearer fixture-token");
	assert.equal(observed[1].body.events[0].params.transaction_id, purchase.transactionId);
	assert.equal(observed[1].body.events[0].params.session_id, 1795718000);
	assert.equal(observed[1].body.consent.ad_user_data, "DENIED");
});

test("relay endpoint rejects browser purchase and requires a signed matching pixel", async (t) => {
	const values = {
		TRACKING_RELAY_SECRET: "test-relay-secret-at-least-thirty-two-characters", FACEBOOK_PIXEL_ID: "12345",
		FACEBOOK_TOKEN: "fixture-token", META_CAPI_BROWSER_PIXEL_ID: "12345", META_GRAPH_API_VERSION: "v25.0",
	};
	for (const [name, value] of Object.entries(values)) {
		const previous = process.env[name];
		process.env[name] = value;
		t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
	}
	const transport = t.mock.method(globalThis, "fetch", async () => new Response('{"events_received":1}'));
	const base = { eventName: "ViewContent", eventId: "view-1", value: 0, currency: "USD", clientUserAgent: "Fixture/1.0", browserPixelId: "12345" };
	async function send(body, signed = true) {
		const timestamp = String(Math.floor(Date.now() / 1000));
		const headers = {
			"x-serene-tracking-timestamp": timestamp,
			"x-serene-tracking-signature": signed ? crypto.createHmac("sha256", values.TRACKING_RELAY_SECRET)
				.update(`${timestamp}.${JSON.stringify(body)}`).digest("hex") : "",
		};
		const response = { statusCode: 0, set() {}, status(value) { this.statusCode = value; return this; }, json() {}, end() {} };
		await triggerFacebookConversionAPI({ body, get: (key) => headers[key] }, response);
		return response.statusCode;
	}
	assert.equal(await send(base, false), 401);
	assert.equal(await send({ ...base, eventName: "Purchase" }), 400);
	assert.equal(await send({ ...base, browserPixelId: "43210" }), 400);
	assert.equal(await send(base), 204);
	assert.equal(transport.mock.callCount(), 1);
});

test("purchase telemetry uses the settled provider amount and is stable across duplicate local references", () => {
	const order = { _id: "25a4bad81b0ec259c972dc31", paymentStatus: "Paid", totalAmount: 99 };
	const payment = { provider: "paypal", id: "CAP-1", live: true, currency: "usd", amount: "12.50" };
	const first = buildConfirmedPurchase(order, payment);
	assert.deepEqual(first, { eventId: "purchase-paypal-CAP-1", transactionId: "purchase-paypal-CAP-1", value: 12.5, currency: "USD" });
	assert.deepEqual(buildConfirmedPurchase({ ...order, _id: "25a4bad81b0ec259c972dc32" }, payment), first);
	assert.equal(buildConfirmedPurchase({ ...order, paymentStatus: "Pending" }, payment), null);
	assert.equal(buildConfirmedPurchase(order, { ...payment, live: false }), null);
	assert.deepEqual(normalizeTrackingContext({ gaClientId: "42.72", fbp: "fb.1.1795718000000.123456789" }), { adsConsent: false, analyticsConsent: false });
});

test("Global Privacy Control suppresses checkout ads signals while retaining consented analytics", () => {
	const request = { get: (key) => ({ "sec-gpc": "1", "user-agent": "Fixture browser" }[key]) };
	const metadata = {
		analyticsConsent: true, adsConsent: true, gaClientId: "42.72", gaSessionId: 1795718000,
		fbp: "fb.1.1795718000000.123456789", fbc: "fb.1.1795718000000.sample",
	};
	assert.deepEqual(getRequestTrackingContext(request, metadata), {
		analyticsConsent: true, adsConsent: false, gaClientId: "42.72", gaSessionId: 1795718000,
		eventSourceUrl: "https://serenejannat.com/cart",
	});
});

test("loading the purchase service alone does not register a conversion receipts model", () => {
	execFileSync(process.execPath, ["-e", `
		const assert = require("node:assert/strict");
		require("./services/purchaseTracking");
		assert.equal(require.cache[require.resolve("./models/purchaseConversion")], undefined);
	`], { cwd: path.resolve(__dirname, ".."), timeout: 2_000 });
});

test("a stalled catalog query cannot postpone a verified payment response", { timeout: 2_000 }, async (t) => {
	let rejectCatalog;
	const stuckQuery = {
		select() { return this; }, maxTimeMS() { return this; },
		lean() { return new Promise((resolve, reject) => { rejectCatalog = reject; }); },
	};
	t.mock.method(Product, "find", () => stuckQuery);
	const started = performance.now();
	const purchase = await trackConfirmedPurchase({
		_id: "25a4bad81b0ec259c972dc31", paymentStatus: "Paid",
		productsNoVariable: [{ productId: "680a7bc8f0b2fd0437cfdbc8", ordered_quantity: 1 }],
		tracking: { analyticsConsent: true },
	}, { provider: "paypal", id: "CAP-SLOW-CATALOG", live: true, currency: "USD", amount: 12.5 });
	assert.ok(performance.now() - started < 1_500);
	assert.equal(purchase.value, 12.5);
	assert.deepEqual(purchase.items, []);
	rejectCatalog(new Error("late lookup failure"));
});

test("purchase products use exact Meta catalog identifiers for POD and stocked variants", () => {
	const id = "680a7bc8f0b2fd0437cfdbc8";
	const sku = "13317982734849225437";
	const variantId = 80301;
	const product = { _id: id, isPrintifyProduct: true, printifyProductDetails: { POD: true, variants: [{ id: variantId, sku }] } };
	const item = { customDesign: { occasion: "Birthday", variantId, variantSku: "ignored-client-sku" } };
	assert.equal(getCatalogItemId(item, product), buildScopedFeedIdentifier(id, sku, "Birthday"));
	assert.equal(getCatalogItemId(item, product), "680a7bc8f0b2fd0437cfdbc8-133179827348492254-96m31z");
	assert.equal(getCatalogItemId({ customDesign: { variantId: 99999 } }, product), "");
	assert.equal(getCatalogItemId({ chosenAttributes: { SubSKU: "blue-XL" } }, { _id: id, productAttributes: [{ SubSKU: "blue-XL" }] }), `${id}-blue-XL`);
});

test("replayed provider settlement only delivers one server purchase", { timeout: 2_000 }, async (t) => {
	const keys = {
		FACEBOOK_PIXEL_ID: "12345", FACEBOOK_TOKEN: "fixture-token", META_CAPI_BROWSER_PIXEL_ID: "12345",
		META_GRAPH_API_VERSION: "v25.0", GA4_MEASUREMENT_ID: "", GA4_API_SECRET: "",
	};
	const saved = Object.fromEntries(Object.keys(keys).map((name) => [name, process.env[name]]));
	for (const [name, value] of Object.entries(keys)) process.env[name] = value;
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const productId = "680a7bc8f0b2fd0437cfdbc8";
	const productQuery = {
		select() { return this; }, maxTimeMS() { return this; },
		async lean() { return [{ _id: productId, productName: "Fixture gift" }]; },
	};
	t.mock.method(Product, "find", () => productQuery);
	const receipts = new Map();
	t.mock.method(PurchaseConversion, "findOneAndUpdate", async (filter, update) => {
		if (receipts.has(filter._id)) throw Object.assign(new Error("duplicate fixture"), { code: 11000 });
		const receipt = { _id: filter._id, ...update.$set };
		receipts.set(filter._id, receipt);
		return receipt;
	});
	let finish;
	const complete = new Promise((resolve) => { finish = resolve; });
	t.mock.method(PurchaseConversion, "updateOne", async (filter, update) => {
		Object.assign(receipts.get(filter._id), update.$set);
		finish();
	});
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, options) => {
		sent.push({ url: String(url), payload: JSON.parse(options.body).data[0] });
		return new Response('{"events_received":1}');
	});

	const order = {
		_id: "25a4bad81b0ec259c972dc31", paymentStatus: "Paid", totalAmount: 99,
		productsNoVariable: [{ productId, ordered_quantity: 2 }],
		customerDetails: { email: "PaidBuyer@example.test" },
		tracking: { adsConsent: true, eventSourceUrl: "https://serenejannat.com/cart?sensitive=1" },
	};
	const payment = { provider: "paypal", id: "CAP-1", live: true, currency: "USD", amount: 12.5 };
	const [original, replay] = await Promise.all([
		trackConfirmedPurchase(order, payment),
		trackConfirmedPurchase({ ...order, _id: "25a4bad81b0ec259c972dc32" }, payment),
	]);
	await complete;
	assert.deepEqual(original, replay);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].payload.event_id, original.eventId);
	assert.equal(sent[0].payload.custom_data.value, 12.5);
	assert.deepEqual(sent[0].payload.custom_data.content_ids, [productId]);
	assert.equal(sent[0].payload.custom_data.num_items, 2);
	assert.equal(sent[0].payload.event_source_url, "https://serenejannat.com/cart");
	assert.deepEqual(sent[0].payload.user_data.em, [crypto.createHash("sha256").update("paidbuyer@example.test").digest("hex")]);
	assert.ok(receipts.get(`meta:${original.eventId}`).sentAt);
});
