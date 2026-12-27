const MAX_FEED_ID_LENGTH = 50;
const POD_OCCASIONS = [
	"Birthday", "Anniversary", "Wedding", "Graduation", "Baby Shower", "Bridal Shower", "Housewarming",
	"Mother's Day", "Father's Day", "Valentine's Day", "Ramadan", "Eid", "Christmas", "Thanksgiving",
	"Retirement", "Get Well Soon", "New Baby", "Just Because",
];

function toFeedToken(value) {
	return String(value ?? "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

function trimFeedToken(value, length) {
	return toFeedToken(value).slice(0, length).replace(/-+$/g, "");
}

function buildScopedFeedIdentifier(primary, secondary, scope) {
	const primaryToken = trimFeedToken(primary, 24) || "item";
	const secondaryToken = toFeedToken(secondary);
	const scopeToken = toFeedToken(scope);
	const raw = [primaryToken, secondaryToken, scopeToken].filter(Boolean).join("-");
	if (raw.length <= MAX_FEED_ID_LENGTH) return raw;
	let hash = 2166136261;
	for (const char of raw) {
		hash ^= char.charCodeAt(0);
		hash = Math.imul(hash, 16777619);
	}
	const suffix = (hash >>> 0).toString(36).slice(0, 6);
	const compact = trimFeedToken(secondaryToken || scopeToken || "variant", MAX_FEED_ID_LENGTH - primaryToken.length - suffix.length - 2);
	return [primaryToken, compact, suffix].filter(Boolean).join("-");
}

function normalizeOption(value) {
	return String(value ?? "").trim().toLowerCase();
}

function catalogVariant(item, product) {
	const custom = item.customDesign || {};
	const selected = item.chosenAttributes || {};
	const candidates = product.printifyProductDetails?.variants || [];
	const selectedId = String(custom.variantId || selected.variantId || "");
	const selectedSku = String(custom.variantSku || selected.variantSku || "");
	return candidates.find((variant) => variant.is_enabled !== false && (
		selectedId ? String(variant.id) === selectedId : selectedSku && String(variant.sku) === selectedSku
	));
}

function catalogAttribute(item, attributes) {
	const selected = item.chosenAttributes || {};
	const sameIdentifier = (a, b) => Boolean(a && b && normalizeOption(a) === normalizeOption(b));
	const direct = attributes.findIndex((attribute) => sameIdentifier(attribute._id, selected._id) ||
		sameIdentifier(attribute.SubSKU, selected.SubSKU) || sameIdentifier(attribute.PK, selected.PK));
	if (direct >= 0) return direct;
	const keys = ["color", "size", "scent"].filter((key) => normalizeOption(selected[key]));
	if (!keys.length) return -1;
	const matches = attributes.map((entry, index) => ({ entry, index })).filter(({ entry }) =>
		keys.every((key) => normalizeOption(entry[key]) === normalizeOption(selected[key])));
	return matches.length === 1 ? matches[0].index : -1;
}

function getCatalogItemId(item, product) {
	if (!product?._id) return "";
	const id = String(product._id);
	if (product.isPrintifyProduct && product.printifyProductDetails?.POD === true) {
		const variant = catalogVariant(item, product);
		if (!variant) return "";
		const occasionValue = normalizeOption(item.customDesign?.occasion || "Birthday");
		const occasion = POD_OCCASIONS.find((name) => normalizeOption(name) === occasionValue);
		if (!occasion) return "";
		return buildScopedFeedIdentifier(id, variant.sku || variant.id, occasion);
	}
	const attributes = Array.isArray(product.productAttributes) ? product.productAttributes : [];
	if (!attributes.length) return id;
	const index = catalogAttribute(item, attributes);
	if (index < 0) return "";
	const { SubSKU, PK } = attributes[index];
	return buildScopedFeedIdentifier(id, toFeedToken(SubSKU) || toFeedToken(PK) || index + 1);
}

function getCatalogPrice(item, product) {
	if (!product) return null;
	if (product.isPrintifyProduct && product.printifyProductDetails?.POD === true) {
		const price = Number(catalogVariant(item, product)?.price);
		return Number.isInteger(price) && price > 0 ? price / 100 : null;
	}
	const attributes = Array.isArray(product.productAttributes) ? product.productAttributes : [];
	const selected = attributes.length ? attributes[catalogAttribute(item, attributes)] : product;
	const price = Number(selected?.priceAfterDiscount) > 0 ? selected.priceAfterDiscount : selected?.price;
	return Number(price) > 0 ? Number(price) : null;
}

module.exports = { buildScopedFeedIdentifier, getCatalogItemId, getCatalogPrice };
