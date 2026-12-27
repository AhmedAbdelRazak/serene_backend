const ShippingOptions = require("../models/shippingoptions");
const Product = require("../models/product");

// Keep the pickup area aligned with Z3StepTwo in the storefront.
const pickupCities = new Set([
	"san bernardino", "riverside", "redlands", "ontario", "fontana", "rancho cucamonga",
	"colton", "loma linda", "highland", "hesperia", "moreno valley", "crestline", "twin peaks",
	"big bear", "blue jay", "inland empire", "anaheim", "orange county", "banning", "upland",
	"chino", "montclair",
]);

async function validCheckoutShipping(order) {
	const option = order?.chosenShippingOption;
	const amount = option?.shippingPrice;
	if ((typeof amount !== "number" && typeof amount !== "string") || String(amount).trim() === "") return false;
	if (Number(amount) !== 0) return Number.isFinite(Number(amount)) && Number(amount) > 0;

	const { state, city } = order.customerDetails || {};
	if (option.carrierName !== "Pickup" || !/^(california|ca)$/i.test(String(state).trim()) ||
		!pickupCities.has(String(city).trim().toLowerCase())) return false;
	if (!Array.isArray(order.productsNoVariable) || !Array.isArray(order.chosenProductQtyWithVariables)) return false;
	const lines = [...order.productsNoVariable, ...order.chosenProductQtyWithVariables];
	if (!lines.length || lines.some((line) => line?.isPrintifyProduct ||
		typeof line?.productId !== "string" || !/^[a-f0-9]{24}$/i.test(line.productId))) return false;
	const ids = [...new Set(lines.map((line) => String(line.productId)))];
	try {
		const [available, stockCount] = await Promise.all([
			ShippingOptions.exists({ carrierName: "Pickup", carrierStatus: true, shippingPrice: 0, shippingPrice_Unit: "USD" }),
			Product.countDocuments({ _id: { $in: ids }, isPrintifyProduct: { $ne: true } }),
		]);
		return Boolean(available) && stockCount === ids.length;
	} catch {
		return false;
	}
}

module.exports = { validCheckoutShipping };
