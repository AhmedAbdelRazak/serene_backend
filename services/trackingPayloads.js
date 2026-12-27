const crypto = require("node:crypto");
const { isIP } = require("node:net");

const STORE_URL = "https://serenejannat.com";
const STORE_HOSTS = new Set(["serenejannat.com", "www.serenejannat.com"]);
const RELAY_EVENTS = new Set([
	"AddPaymentInfo", "AddToCart", "AddToWishlist", "CompleteRegistration", "Contact",
	"CustomizeProduct", "InitiateCheckout", "Lead", "PageView", "PreviewDesign", "Search", "ViewContent",
]);
const TRACKING_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const CATALOG_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const CURRENCY = /^[A-Z]{3}$/;
const FACEBOOK_COOKIE = /^fb\.\d{1,2}\.\d{10,16}\.[a-zA-Z0-9_-]{1,256}$/;
const MAX_ITEMS = 100;

function boundedString(value, max) {
	return typeof value === "string" && value.length <= max ? value.trim() : "";
}

function normalizeSourceUrl(value, fallback = STORE_URL) {
	try {
		const url = new URL(boundedString(value, 1024));
		if (url.protocol === "https:" && STORE_HOSTS.has(url.hostname) && !url.port && !url.username && !url.password) {
			return `${STORE_URL}${url.pathname}`;
		}
	} catch {}
	return fallback;
}

function normalizeCookie(value) {
	return typeof value === "string" && FACEBOOK_COOKIE.test(value) ? value : "";
}

function normalizeTrackingContext(value = {}, userAgent, globalPrivacyControl = false) {
	const context = value && typeof value === "object" ? value : {};
	const adsConsent = context.adsConsent === true && !globalPrivacyControl;
	const analyticsConsent = context.analyticsConsent === true;
	const gaClientId = boundedString(context.gaClientId, 48);
	const gaSessionId = /^\d{1,15}$/.test(String(context.gaSessionId || "")) ? Number(context.gaSessionId) : 0;
	const clientUserAgent = boundedString(userAgent || context.clientUserAgent, 600);
	return {
		adsConsent,
		analyticsConsent,
		...(adsConsent && { fbp: normalizeCookie(context.fbp), fbc: normalizeCookie(context.fbc) }),
		...(adsConsent && clientUserAgent && !/[\x00-\x1F\x7F]/.test(clientUserAgent) && { clientUserAgent }),
		...(analyticsConsent && /^\d{1,20}\.\d{1,20}$/.test(gaClientId) && { gaClientId }),
		...(analyticsConsent && gaSessionId > 0 && { gaSessionId }),
		...((adsConsent || analyticsConsent) && { eventSourceUrl: normalizeSourceUrl(context.eventSourceUrl, `${STORE_URL}/cart`) }),
	};
}

function getRequestTrackingContext(req, context) {
	const globalPrivacyControl = String(req.get("sec-gpc") || "").split(",").some((value) => value.trim() === "1");
	return normalizeTrackingContext(context, req.get("user-agent"), globalPrivacyControl);
}

function verifyRelaySignature({ timestamp, signature, body, secret, now = Date.now() }) {
	if (typeof secret !== "string" || secret.length < 32 || typeof timestamp !== "string" ||
		!/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 90 ||
		typeof signature !== "string" || !/^[a-fA-F0-9]{64}$/.test(signature) ||
		typeof body !== "string" || Buffer.byteLength(body) > 16_384) return false;
	const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
	return crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

function normalizeAmount(value) {
	if ((typeof value !== "number" && typeof value !== "string") || value === "") return null;
	const amount = Number(value);
	return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000 ? Math.round(amount * 100) / 100 : null;
}

function normalizeMetaContents(contents) {
	return (Array.isArray(contents) ? contents : []).slice(0, MAX_ITEMS).flatMap((item) => {
		const id = boundedString(item?.id, 80);
		const quantity = Number(item?.quantity);
		if (!CATALOG_ID.test(id) || !Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) return [];
		const itemPrice = normalizeAmount(item?.item_price);
		return [{ id, quantity, ...(itemPrice !== null && { item_price: itemPrice }) }];
	});
}

function sha256(value) {
	return crypto.createHash("sha256").update(value).digest("hex");
}

function buildMetaUserData(input, customer = {}) {
	const userData = {};
	const email = boundedString(customer.email, 254).toLowerCase();
	if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) userData.em = [sha256(email)];
	let phone = boundedString(customer.phone, 42).replace(/\D/g, "");
	if (phone.length === 10) phone = `1${phone}`;
	if (/^\d{11,15}$/.test(phone)) userData.ph = [sha256(phone)];
	const fbp = normalizeCookie(input.fbp);
	const fbc = normalizeCookie(input.fbc);
	const userAgent = boundedString(input.clientUserAgent, 600);
	const ipAddress = boundedString(input.clientIpAddress, 64);
	if (fbp) userData.fbp = fbp;
	if (fbc) userData.fbc = fbc;
	if (userAgent && !/[\x00-\x1F\x7F]/.test(userAgent)) userData.client_user_agent = userAgent;
	if (isIP(ipAddress)) userData.client_ip_address = ipAddress;
	return userData;
}

function buildMetaEvent(input, { customer, now = Date.now(), purchase = false } = {}) {
	const eventName = input?.eventName;
	if (purchase ? eventName !== "Purchase" : !RELAY_EVENTS.has(eventName)) return null;
	if (typeof input.eventId !== "string" || !TRACKING_ID.test(input.eventId)) return null;
	const amount = normalizeAmount(input.value);
	const currency = boundedString(input.currency, 3).toUpperCase();
	if (amount === null || !CURRENCY.test(currency)) return null;
	const userData = buildMetaUserData(input, purchase ? customer : undefined);
	if (!Object.keys(userData).length) return null;
	const contents = normalizeMetaContents(input.contents);
	const customData = { value: amount, currency };
	if (purchase && typeof input.orderId === "string" && TRACKING_ID.test(input.orderId)) customData.order_id = input.orderId;
	if (contents.length) Object.assign(customData, {
		content_type: "product",
		content_ids: [...new Set(contents.map(({ id }) => id))],
		contents,
		num_items: contents.reduce((sum, { quantity }) => sum + quantity, 0),
	});
	const searchString = boundedString(input.searchString, 100);
	if (eventName === "Search" && /^[\p{L}\p{N}\s'-]+$/u.test(searchString)) customData.search_string = searchString;
	return {
		event_name: eventName,
		event_time: Math.floor(now / 1000),
		event_id: input.eventId,
		action_source: "website",
		event_source_url: normalizeSourceUrl(input.eventSourceUrl),
		user_data: userData,
		custom_data: customData,
	};
}

function getMetaSettings(env = process.env) {
	const pixelId = boundedString(env.FACEBOOK_PIXEL_ID, 32);
	const browserPixelId = boundedString(env.META_CAPI_BROWSER_PIXEL_ID, 32);
	const token = boundedString(env.FACEBOOK_TOKEN, 1024);
	const version = env.META_GRAPH_API_VERSION || "v25.0";
	const supportedVersion = /^v\d{2,3}\.0$/.test(version) && Number(version.slice(1, -2)) >= 25;
	return /^\d{5,32}$/.test(pixelId) && browserPixelId === pixelId && token && token !== "replace_me" && supportedVersion
		? { pixelId, token, version }
		: null;
}

function getGaSettings(env = process.env) {
	const measurementId = boundedString(env.GA4_MEASUREMENT_ID, 32);
	const secret = boundedString(env.GA4_API_SECRET, 128);
	return /^G-[A-Z0-9]+$/.test(measurementId) && secret && secret !== "replace_me" ? { measurementId, secret } : null;
}

async function sendMetaEvent(event, settings, transport = fetch) {
	const response = await transport(`https://graph.facebook.com/${settings.version}/${settings.pixelId}/events`, {
		method: "POST",
		redirect: "error",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.token}` },
		body: JSON.stringify({ data: [event] }),
		signal: AbortSignal.timeout(4_000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		return false;
	}
	const data = await response.json();
	return Number(data?.events_received) === 1;
}

async function sendGaPurchase(purchase, context, timestamp, settings, transport = fetch) {
	const url = new URL("https://www.google-analytics.com/mp/collect");
	url.search = new URLSearchParams({ measurement_id: settings.measurementId, api_secret: settings.secret });
	const response = await transport(url, {
		method: "POST",
		redirect: "error",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_id: context.gaClientId,
			timestamp_micros: timestamp * 1000,
			consent: {
				ad_user_data: context.adsConsent ? "GRANTED" : "DENIED",
				ad_personalization: "DENIED",
			},
			events: [{ name: "purchase", params: {
				transaction_id: purchase.transactionId,
				currency: purchase.currency,
				value: purchase.analyticsValue ?? purchase.value,
				...(purchase.shipping != null && { shipping: purchase.shipping }),
				items: purchase.items,
				...(context.gaSessionId && { session_id: context.gaSessionId, engagement_time_msec: 1 }),
			} }],
		}),
		signal: AbortSignal.timeout(4_000),
	});
	await response.body?.cancel();
	return response.ok;
}

module.exports = {
	buildMetaEvent, getGaSettings, getMetaSettings, getRequestTrackingContext, normalizeAmount, normalizeTrackingContext,
	sendGaPurchase, sendMetaEvent, verifyRelaySignature,
};
