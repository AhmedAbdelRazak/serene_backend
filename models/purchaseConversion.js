const mongoose = require("mongoose");

const purchaseConversionSchema = new mongoose.Schema({
	_id: { type: String, required: true },
	leaseUntil: { type: Date, required: true },
	sentAt: { type: Date, default: null },
	expiresAt: { type: Date, required: true, expires: 0 },
}, { versionKey: false });

module.exports = mongoose.model("PurchaseConversion", purchaseConversionSchema);
