const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

// Isolate controller imports from external providers, secrets and MongoDB.
function createController(Order, Product = {}) {
	const handlers = {};
	const stubs = {
		"../models/order": { Order },
		"../models/product": Product,
		"@sendgrid/mail": { setApiKey() {} },
		twilio: () => ({}),
		square: { Client: class {}, Environment: {} },
		path: require("node:path"),
	};
	vm.runInNewContext(readFileSync(require.resolve("../controllers/order"), "utf8"), {
		exports: handlers,
		require: (id) => stubs[id] || {},
		process: { env: {} },
		__dirname,
	});
	return handlers;
}

function makeResponse() {
	return {
		statusCode: 200,
		status(code) { this.statusCode = code; return this; },
		json(data) { this.body = data; return this; },
	};
}

function fixture() {
	let row = {
		_id: "fixture",
		status: "In Process",
		totalAmountAfterDiscount: 29.99,
		totalAmount: 39.99,
		totalOrderQty: 1,
		productsNoVariable: [{ productId: "vase", ordered_quantity: 1, price: 29.99 }],
		chosenProductQtyWithVariables: [],
		chosenShippingOption: { shippingPrice: 10 },
	};
	const writes = [];
	const handlers = createController({
		findById: async () => ({ ...row }),
		findByIdAndUpdate: async (id, update) => (row = { ...row, ...update.$set }),
		findOneAndUpdate: async (match, update) => {
			if (match.status !== row.status) return null;
			return (row = { ...row, ...update.$set });
		},
	}, { bulkWrite: async (ops) => writes.push(...ops) });
	return {
		writes,
		update: async (body) => {
			const res = makeResponse();
			await handlers.updateSingleOrder({ params: { orderId: row._id }, body }, res);
			return res;
		},
	};
}

test("administrative changes leave the original discounted price intact", async () => {
	const { update, writes } = fixture();
	for (const [updateType, value] of [
		["trackingNumber", "demo-tracking"],
		["orderExpenses", { Packaging: 2 }],
		["customerDetails", { city: "Example" }],
		["status", "Shipped"],
	]) {
		const response = await update({ updateType, [updateType]: value });
		assert.equal(response.statusCode, 200);
		assert.equal(response.body[updateType], value);
		assert.equal(response.body.totalAmountAfterDiscount, 29.99);
		assert.equal(response.body.totalAmount, 39.99);
	}
	assert.equal(writes.length, 0);
});

test("simultaneous and repeated cancellation requests restore stock once", async () => {
	const { update, writes } = fixture();
	const cancel = { updateType: "status", status: "Cancelled" };
	const results = await Promise.all([update(cancel), update(cancel)]);
	assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
	assert.equal((await update({ updateType: "cancel" })).body.status, "Cancelled");
	assert.equal(writes.length, 1);
	assert.equal(writes[0].updateOne.update.$inc.quantity, 1);
});

test("open orders page uses stable sorting and totals across all matching records", async () => {
	let pipeline;
	const handlers = createController({
		aggregate: async (query) => {
			pipeline = query;
			return [{ totalRecords: 51, totalQuantity: 72, totalAmount: 1250, orders: [] }];
		},
	});
	const res = makeResponse();
	await handlers.listOfAggregatedForPagination({
		params: { status: "open", page: "2", records: "30", startDate: "all", endDate: "all" },
	}, res);
	assert.equal(res.body.totalPages, 2);
	assert.equal(res.body.totalQuantity, 72);
	assert.equal(res.body.totalAmount, 1250);
	assert.ok(pipeline[0].$match.status.$nin.includes("Cancelled"));
	const { orders, totals } = pipeline[1].$facet;
	assert.equal(orders[0].$sort._id, -1);
	assert.equal(orders[1].$skip, 30);
	assert.equal(totals[0].$group.count.$sum, 1);
});

test("search matches literal punctuation instead of interpreting it as a pattern", async () => {
	let regex;
	const handlers = createController({
		find: (query) => {
			regex = query.$or.find((filter) => filter.invoiceNumber).invoiceNumber;
			return { select: () => ({ sort: async () => [] }) };
		},
	});
	const res = makeResponse();
	await handlers.orderSearch({ params: { orderquery: "A+B[." } }, res);
	assert.equal(res.statusCode, 404);
	assert.ok(regex.test("a+b[."));
	assert.ok(!regex.test("aab[."));
});
