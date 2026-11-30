const axios = require("axios");

const MAX_PREVIEWS = 48;
const PREVIEW_LIFETIME_MS = 20 * 60 * 1000;
const EXPIRY_RETRY_DELAY_MS = 30_000;
const PROVIDER_BASE = "https://api.printify.com/v1";

function normalizePreviewProductId(value) {
	return typeof value === "string" && /^[a-f0-9]{24}$/i.test(value) ? value.toLowerCase() : "";
}

function normalizePreviewShopId(value) {
	if (typeof value !== "string" && typeof value !== "number") return "";
	return /^[1-9]\d{0,14}$/.test(String(value)) ? String(value) : "";
}

async function deleteOwnedPreviewDraft({ id, shopId, description, token }, transport = axios) {
	const url = `${PROVIDER_BASE}/shops/${shopId}/products/${id}.json`;
	const options = {
		headers: { Authorization: `Bearer ${token}`, "User-Agent": "SereneJannat-POD-Preview/1.0" },
		timeout: 8_000,
	};
	try {
		const { data: draft } = await transport.get(url, options);
		const owned = normalizePreviewProductId(draft?.id) === id && normalizePreviewShopId(draft?.shop_id) === shopId &&
			draft.description === description && draft.visible === false && draft.is_locked === false &&
			!draft.external?.id && !draft.external?.handle;
		if (!owned) return { deleted: false, changed: true, shopId };
		await transport.delete(url, options);
		return { deleted: true, shopId };
	} catch (error) {
		if (error?.response?.status === 404) return { deleted: false, notFound: true, shopId };
		throw error;
	}
}

function createPodPreviewDraftRegistry({
	capacity = MAX_PREVIEWS,
	lifetime = PREVIEW_LIFETIME_MS,
	removeDraft = deleteOwnedPreviewDraft,
	schedule = setTimeout,
	cancelTimer = clearTimeout,
	onExpiryError = () => console.warn("Could not clean up an expired Printify preview draft."),
} = {}) {
	const pending = new Set();
	const drafts = new Map();

	function reserve() {
		if (pending.size + drafts.size >= capacity) return null;
		const reservation = {};
		pending.add(reservation);
		return reservation;
	}

	function release(reservation) {
		pending.delete(reservation);
	}

	function forget(draft) {
		if (drafts.get(draft.id) !== draft) return;
		cancelTimer(draft.expiryTimer);
		drafts.delete(draft.id);
	}

	function scheduleExpiry(draft, delay) {
		draft.expiryTimer = schedule(() => {
			void cleanup(draft.id, draft.shopId).catch(() => {
				if (drafts.get(draft.id) !== draft) return;
				draft.expiryFailures += 1;
				if (draft.expiryFailures < 3) scheduleExpiry(draft, EXPIRY_RETRY_DELAY_MS);
				else {
					forget(draft);
					onExpiryError();
				}
			});
		}, delay);
		draft.expiryTimer?.unref?.();
	}

	function register(reservation, { id, shopId, description, token }) {
		const normalizedId = normalizePreviewProductId(id);
		const normalizedShop = normalizePreviewShopId(shopId);
		if (!pending.has(reservation) || !normalizedId || !normalizedShop || !description || !token || drafts.has(normalizedId)) return false;
		release(reservation);
		const draft = { id: normalizedId, shopId: normalizedShop, description, token, expiryFailures: 0 };
		drafts.set(normalizedId, draft);
		scheduleExpiry(draft, lifetime);
		return true;
	}

	async function cleanup(id, shopIdHint) {
		const draft = drafts.get(normalizePreviewProductId(id));
		if (!draft || (shopIdHint != null && normalizePreviewShopId(shopIdHint) !== draft.shopId)) return null;
		if (!draft.cleanupPromise) {
			draft.cleanupPromise = Promise.resolve().then(() => removeDraft(draft)).then((result) => {
				forget(draft);
				return result;
			}).catch((error) => {
				draft.cleanupPromise = null;
				throw error;
			});
		}
		return draft.cleanupPromise;
	}

	return { reserve, release, register, cleanup };
}

module.exports = { createPodPreviewDraftRegistry, deleteOwnedPreviewDraft, normalizePreviewShopId };
