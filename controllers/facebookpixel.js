const { buildMetaEvent, getMetaSettings, sendMetaEvent, verifyRelaySignature } = require("../services/trackingPayloads");

exports.triggerFacebookConversionAPI = async (req, res) => {
	res.set("Cache-Control", "no-store");
	if (!verifyRelaySignature({
		timestamp: req.get("x-serene-tracking-timestamp"),
		signature: req.get("x-serene-tracking-signature"),
		body: JSON.stringify(req.body),
		secret: process.env.TRACKING_RELAY_SECRET,
	})) return res.status(401).json({ error: "Invalid tracking relay signature." });

	const event = buildMetaEvent(req.body);
	if (!event) return res.status(400).json({ error: "Invalid tracking event." });
	const settings = getMetaSettings();
	if (!settings) return res.status(503).json({ error: "Conversion tracking unavailable." });
	if (req.body.browserPixelId !== settings.pixelId) return res.status(400).json({ error: "Invalid tracking event." });

	const accepted = await sendMetaEvent(event, settings).catch(() => false);
	if (!accepted) return res.status(502).json({ error: "Conversion tracking unavailable." });
	return res.status(204).end();
};
