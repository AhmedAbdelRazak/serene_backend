const assert = require("node:assert/strict");
const { test } = require("node:test");
const Product = require("../models/product");
const ShippingOptions = require("../models/shippingoptions");
const PurchaseConversion = require("../models/purchaseConversion");
const { validCheckoutShipping } = require("../services/checkoutPickup");
const { checkoutBreakdown, trackConfirmedPurchase } = require("../services/purchaseTracking");

const productId = "6694a0ee8604721a6bbb0048";
const order = {
	_id: "25a4bad81b0ec259c972dc31", paymentStatus: "Paid", totalAmount: 35.99, totalAmountAfterDiscount: 35.99,
	chosenShippingOption: { carrierName: "UPS", shippingPrice: 10 },
	customerDetails: { state: "California", city: "Riverside" },
	productsNoVariable: [{ productId, ordered_quantity: 1, price: 25.99 }],
	chosenProductQtyWithVariables: [],
};
const payment = { provider: "paypal", id: "CAP-GLASS", live: true, currency: "USD", amount: "35.99" };

test("zero shipping is accepted only for enabled local pickup of stock items", async (t) => {
	const pickup = { ...order, chosenShippingOption: { carrierName: "Pickup", shippingPrice: 0 } };
	let stock = 1;
	let enabled = true;
	t.mock.method(ShippingOptions, "exists", async (filter) => {
		assert.deepEqual(filter, { carrierName: "Pickup", shippingPrice: 0, carrierStatus: true, shippingPrice_Unit: "USD" });
		return enabled;
	});
	t.mock.method(Product, "countDocuments", async (filter) => {
		assert.deepEqual(filter, { _id: { $in: [productId] }, isPrintifyProduct: { $ne: true } });
		return stock;
	});
	assert.equal(await validCheckoutShipping(order), true);
	assert.equal(await validCheckoutShipping(pickup), true);
	assert.equal(await validCheckoutShipping({ ...pickup, chosenShippingOption: { carrierName: "UPS", shippingPrice: 0 } }), false);
	assert.equal(await validCheckoutShipping({ ...pickup, chosenShippingOption: { carrierName: "Pickup", shippingPrice: -1 } }), false);
	assert.equal(await validCheckoutShipping({ ...pickup, customerDetails: { state: "Nevada", city: "Riverside" } }), false);
	assert.equal(await validCheckoutShipping({ ...pickup, customerDetails: { state: "CA", city: "Fresno" } }), false);
	assert.equal(await validCheckoutShipping({ ...pickup, productsNoVariable: [{ productId, isPrintifyProduct: true }] }), false);
	stock = 0;
	assert.equal(await validCheckoutShipping(pickup), false);
	stock = 1;
	enabled = false;
	assert.equal(await validCheckoutShipping(pickup), false);
});

test("PayPal merchandise, discounted shipping and quantities reconcile to cents", () => {
	const purchase = { currency: "USD", value: 35.99 };
	assert.deepEqual(checkoutBreakdown(order, purchase), { analyticsValue: 25.99, shipping: 10, prices: [25.99] });
	const pickup = { ...order, totalAmount: 25.99, totalAmountAfterDiscount: 25.99, chosenShippingOption: { shippingPrice: 0 } };
	assert.deepEqual(checkoutBreakdown(pickup, { ...purchase, value: 25.99 }), { analyticsValue: 25.99, shipping: 0, prices: [25.99] });
	const discounted = {
		...order, totalAmount: 80.97, totalAmountAfterDiscount: 72.87, appliedCoupon: { discount: 10 },
		productsNoVariable: [{ productId, ordered_quantity: 2, price: 25.99 }, { ordered_quantity: 1, price: 18.99 }],
	};
	const result = checkoutBreakdown(discounted, { ...purchase, value: 72.87 });
	assert.equal(result.shipping, 9);
	assert.equal(result.analyticsValue, 63.87);
	assert.equal((result.prices[0] * 2 + result.prices[1]).toFixed(2), "63.87");
	assert.equal(checkoutBreakdown(order, { ...purchase, value: 45 }), null);
	assert.equal(checkoutBreakdown({ ...order, chosenShippingOption: {} }, purchase), null);
	assert.equal(checkoutBreakdown({ ...order, totalAmountAfterDiscount: 1 }, { ...purchase, value: 1 }), null);
});

test("browser gets verified prices and one Purchase route, never a second GA4 sender", { timeout: 2_500 }, async (t) => {
	for (const key of ["GA4_MEASUREMENT_ID", "GA4_API_SECRET", "FACEBOOK_TOKEN"]) {
		const previous = process.env[key];
		process.env[key] = "";
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	let price = 25.99;
	t.mock.method(Product, "find", () => ({
		select() { return this; }, maxTimeMS() { return this; },
		async lean() { return [{ _id: productId, productName: "Glass Vase", priceAfterDiscount: price }]; },
	}));
	const requests = [];
	t.mock.method(globalThis, "fetch", async (_url, options) => {
		requests.push(JSON.parse(options.body));
		return new Response(null, { status: 204 });
	});
	const context = { analyticsConsent: true, adsConsent: true, gaClientId: "42.72", gaSessionId: 1795718000 };
	const browser = await trackConfirmedPurchase(order, payment, context);
	assert.equal(browser.ga4Server, undefined);
	assert.equal(browser.value, 35.99);
	assert.equal(browser.analyticsValue, 25.99);
	assert.equal(browser.shipping, 10);
	assert.deepEqual(browser.items, [{ item_id: productId, item_name: "Glass Vase", price: 25.99, quantity: 1 }]);
	price = 34.99;
	const mismatched = await trackConfirmedPurchase(order, payment, context);
	assert.equal(mismatched.items[0].price, undefined);
	assert.equal(requests.length, 0);
	assert.equal(await trackConfirmedPurchase(order, payment, {}), null);

	price = 25.99;
	process.env.GA4_MEASUREMENT_ID = "G-FIXTURE";
	process.env.GA4_API_SECRET = "fixture-api-secret";
	t.mock.method(PurchaseConversion, "findOneAndUpdate", async () => ({}));
	let finish;
	const complete = new Promise((resolve) => { finish = resolve; });
	t.mock.method(PurchaseConversion, "updateOne", async () => finish());
	const server = await trackConfirmedPurchase(order, payment, context);
	await complete;
	assert.equal(server.ga4Server, true);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].consent.ad_personalization, "DENIED");
	const [event] = requests[0].events;
	assert.equal(event.name, "purchase");
	assert.equal(event.params.transaction_id, browser.transactionId);
	assert.equal(event.params.value, 25.99);
	assert.equal(event.params.shipping, 10);
	assert.deepEqual(event.params.items, browser.items);
});
