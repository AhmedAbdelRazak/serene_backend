const Product = require("../models/product");
const { getCatalogItemId, getCatalogPrice } = require("./purchaseCatalog");
const {
	buildMetaEvent, getGaSettings, getMetaSettings, normalizeAmount, normalizeTrackingContext,
	sendGaPurchase, sendMetaEvent,
} = require("./trackingPayloads");

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const PROVIDER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const PROVIDERS = new Set(["paypal", "stripe", "square"]);
const CATALOG_RESPONSE_BUDGET = 750;
const MAX_AGE = 2 * 24 * 60 * 60 * 1000;
const RECEIPT_TTL = 8 * 24 * 60 * 60 * 1000;

function reportTrackingFailure(stage) {
	console.warn(`Purchase tracking ${stage} could not be completed.`);
}

function catalogOrders(order) {
	return [...(order.productsNoVariable || []), ...(order.chosenProductQtyWithVariables || [])];
}

function cents(value) {
	const amount = normalizeAmount(value);
	return amount === null ? null : Math.round(amount * 100);
}

// Only split a USD checkout that reconciles to the provider's capture.
// The current checkout applies its coupon to the whole order, including shipping.
function checkoutBreakdown(order, purchase) {
	const lines = catalogOrders(order);
	if (purchase.currency !== "USD" || !lines.length || lines.length > 100) return null;
	const shipping = cents(order.chosenShippingOption?.shippingPrice);
	const captured = cents(purchase.value);
	if (shipping === null || !captured) return null;
	let subtotal = 0;
	for (const line of lines) {
		const price = cents(line?.price);
		const quantity = Number(line?.ordered_quantity);
		if (!price || !Number.isInteger(quantity) || quantity <= 0 || quantity > 10_000) return null;
		subtotal += price * quantity;
	}
	const gross = subtotal + shipping;
	if (gross !== cents(order.totalAmount) ||
		captured !== cents(order.totalAmountAfterDiscount ?? order.totalAmount) || captured > gross) return null;
	if (gross !== captured) {
		const percent = Number(order.appliedCoupon?.discount);
		if (!(percent > 0 && percent < 100) || Math.abs(gross * (1 - percent / 100) - captured) > 0.501) return null;
	}
	const paidShipping = Math.round(shipping * captured / gross);
	const merchandise = captured - paidShipping;
	let accumulated = 0;
	let allocated = 0;
	const prices = lines.map((line) => {
		const quantity = Number(line.ordered_quantity);
		accumulated += cents(line.price) * quantity;
		const next = Math.round(merchandise * accumulated / subtotal);
		const price = (next - allocated) / quantity / 100;
		allocated = next;
		return price;
	});
	return { analyticsValue: merchandise / 100, shipping: paidShipping / 100, prices };
}

async function resolvePurchaseItems(order, breakdown) {
	const lines = catalogOrders(order).slice(0, 100);
	const itemProductId = (item) => String(item?.productId || item?._id || "");
	const ids = [...new Set(lines.map(itemProductId).filter((id) => OBJECT_ID.test(id)))];
	if (!ids.length) return [];
	const products = await Product.find({ _id: { $in: ids } })
		.select("productName price priceAfterDiscount productAttributes isPrintifyProduct printifyProductDetails").maxTimeMS(650).lean();
	const catalog = new Map(products.map((product) => [String(product._id), product]));
	const canPrice = breakdown && lines.every((line) =>
		cents(getCatalogPrice(line, catalog.get(itemProductId(line)))) === cents(line.price));
	return lines.flatMap((line, index) => {
		const product = catalog.get(itemProductId(line));
		const id = getCatalogItemId(line, product);
		const quantity = Number(line?.ordered_quantity);
		if (!id || !Number.isInteger(quantity) || quantity <= 0 || quantity > 10_000) return [];
		const name = typeof product.productName === "string" ? product.productName.slice(0, 120).trim() : "";
		return [{ item_id: id, quantity, ...(name && { item_name: name }),
			...(canPrice && { price: breakdown.prices[index] }) }];
	});
}

async function resolvePurchaseItemsWithinDeadline(order, breakdown) {
	let timer;
	try {
		const deadline = new Promise((resolve) => {
			timer = setTimeout(() => {
				reportTrackingFailure("catalog deadline");
				resolve([]);
			}, CATALOG_RESPONSE_BUDGET);
		});
		return await Promise.race([resolvePurchaseItems(order, breakdown), deadline]);
	} catch {
		reportTrackingFailure("catalog lookup");
		return [];
	} finally {
		clearTimeout(timer);
	}
}

function buildConfirmedPurchase(order, payment) {
	if (!order?._id || !["Paid", "Paid Via Link"].includes(order.paymentStatus) || payment?.live !== true ||
		!PROVIDERS.has(payment.provider) || typeof payment.id !== "string" || !PROVIDER_ID.test(payment.id)) return null;
	const currency = typeof payment.currency === "string" ? payment.currency.toUpperCase() : "";
	const value = normalizeAmount(payment.amount);
	if (!/^[A-Z]{3}$/.test(currency) || value === null || value <= 0) return null;
	const eventId = `purchase-${payment.provider}-${payment.id}`;
	return { eventId, transactionId: eventId, value, currency };
}

async function dispatchOnce(destination, eventId, send) {
	const PurchaseConversion = require("../models/purchaseConversion");
	const now = new Date();
	const leaseUntil = new Date(now.getTime() + 15_000);
	const _id = `${destination}:${eventId}`;
	const receipt = await PurchaseConversion.findOneAndUpdate({ _id, sentAt: null, leaseUntil: { $lte: now } }, {
		$set: { leaseUntil, expiresAt: new Date(now.getTime() + RECEIPT_TTL) },
	}, { new: true, upsert: true, maxTimeMS: 2_000 }).catch((error) => {
		if (error.code === 11000) return null;
		throw error;
	});
	if (!receipt) return;
	const accepted = await send().catch(() => false);
	await PurchaseConversion.updateOne({ _id, leaseUntil }, {
		$set: accepted ? { sentAt: new Date() } : { leaseUntil: new Date(0) },
	}, { maxTimeMS: 2_000 });
	if (!accepted) reportTrackingFailure(destination);
}

async function dispatchPurchase(purchase, context, customer, timestamp) {
	const tasks = [];
	const metaSettings = getMetaSettings();
	const gaSettings = getGaSettings();
	if (metaSettings && context.adsConsent) {
		const event = buildMetaEvent({
			...context,
			eventName: "Purchase",
			eventId: purchase.eventId,
			orderId: purchase.transactionId,
			currency: purchase.currency,
			value: purchase.value,
			contents: purchase.items.map(({ item_id: id, quantity }) => ({ id, quantity })),
		}, { customer, now: timestamp, purchase: true });
		if (event) tasks.push(dispatchOnce("meta", purchase.eventId, () => sendMetaEvent(event, metaSettings)));
	}
	if (gaSettings && purchase.ga4Server) {
		tasks.push(dispatchOnce("ga4", purchase.eventId, () => sendGaPurchase(purchase, context, timestamp, gaSettings)));
	}
	const results = await Promise.allSettled(tasks);
	if (results.some((result) => result.status === "rejected")) reportTrackingFailure("delivery receipt");
}

async function trackConfirmedPurchase(order, payment, tracking = order?.tracking) {
	try {
		const context = normalizeTrackingContext(tracking);
		if (!context.adsConsent && !context.analyticsConsent) return null;
		const purchase = buildConfirmedPurchase(order, payment);
		if (!purchase) return null;
		const now = Date.now();
		const timestamp = payment.timestamp || now;
		if (!Number.isSafeInteger(timestamp) || timestamp < now - MAX_AGE || timestamp > now + 300_000) return null;
		const breakdown = payment.provider === "paypal" ? checkoutBreakdown(order, purchase) : null;
		if (breakdown) {
			purchase.analyticsValue = breakdown.analyticsValue;
			purchase.shipping = breakdown.shipping;
		}
		purchase.items = await resolvePurchaseItemsWithinDeadline(order, breakdown);
		// Choose one GA4 sender before returning the browser's purchase payload.
		if (context.analyticsConsent && context.gaClientId && purchase.items.length && getGaSettings()) {
			purchase.ga4Server = true;
		}
		void dispatchPurchase(purchase, context, order.customerDetails, timestamp).catch(() => reportTrackingFailure("dispatch"));
		return purchase;
	} catch {
		reportTrackingFailure("preparation");
		return null;
	}
}

module.exports = { buildConfirmedPurchase, checkoutBreakdown, trackConfirmedPurchase };
