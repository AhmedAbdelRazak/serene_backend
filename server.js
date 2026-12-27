/** @format */

const express = require("express");
const mongoose = require("mongoose");
require("dotenv").config();
const morgan = require("morgan");
const cors = require("cors");
const compression = require("compression");
const { readdirSync } = require("fs");

const http = require("http");
const socketIo = require("socket.io");
const cron = require("node-cron");
const axios = require("axios");

// You can override this in .env if needed, otherwise localhost:8101
const API_BASE_URL = process.env.API_BASE_URL || "http://localhost:8101";

// app
const app = express();

const stripeController = require("./controllers/stripeController");
const { closeInactiveSupportCases } = require("./controllers/supportcase");
app.post(
	"/api/stripe/webhook",
	express.raw({ type: "application/json" }), // <‑‑ no json/body‑parser here
	stripeController.webhook,
);

const server = http.createServer(app);

// db
mongoose.set("strictQuery", false);
mongoose
	.connect(process.env.DATABASE)
	.then(() => console.log("MongoDB Atlas is connected"))
	.catch((err) => console.log("DB Connection Error: ", err));

// middlewares
app.use(morgan("dev"));
app.use(cors());
app.use(
	compression({
		threshold: 1024,
	}),
);
app.use(express.json({ limit: "50mb" }));
app.use("/api", (req, res, next) => {
	res.set("X-Robots-Tag", "noindex, nofollow, noarchive");
	next();
});

app.get("/", (req, res) => {
	res.send("Hello From ecommerce API");
});

// Create the io instance
const io = socketIo(server, {
	cors: {
		origin: "*",
		methods: ["GET", "POST"],
		allowedHeaders: ["Authorization"],
		credentials: true,
	},
});

// Pass the io instance to the app
app.set("io", io);
global.io = io;

// routes middlewares
readdirSync("./routes").map((r) => app.use("/api", require(`./routes/${r}`)));

app.use((err, req, res, next) => {
	console.error("Unhandled API error:", {
		method: req?.method,
		path: req?.originalUrl,
		message: err?.message || err,
		stack: err?.stack || null,
	});

	if (res.headersSent) {
		return next(err);
	}

	const statusCode =
		Number.isInteger(err?.statusCode) && err.statusCode >= 400
			? err.statusCode
			: 500;
	return res.status(statusCode).json({
		error:
			statusCode >= 500
				? "Internal server error"
				: err?.message || "Request failed",
	});
});

process.on("unhandledRejection", (reason) => {
	console.error("Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (error) => {
	console.error("Uncaught exception:", error);
});

// ========== CRON JOBS ==========

const RUN_SERENE_SCHEDULERS = process.env.RUN_SERENE_SCHEDULERS !== "false";
const configuredSchedulerTimeout = Number(
	process.env.SERENE_SCHEDULER_REQUEST_TIMEOUT_MS,
);
const SCHEDULER_REQUEST_TIMEOUT_MS =
	Number.isFinite(configuredSchedulerTimeout) && configuredSchedulerTimeout > 0
		? configuredSchedulerTimeout
		: 300000;

const withoutOverlap = (jobName, task) => {
	let running = false;

	return async () => {
		if (running) {
			console.warn(
				`[scheduler] Skipping ${jobName}: its previous run is still active`,
			);
			return;
		}

		running = true;
		try {
			await task();
		} catch (error) {
			console.error(
				`[scheduler] ${jobName} failed:`,
				error.message || error,
			);
		} finally {
			running = false;
		}
	};
};

if (RUN_SERENE_SCHEDULERS) {
	console.log("Serene scheduled jobs are ENABLED");

	// Run once per hour. "*/59" incorrectly fires at minutes 0 and 59.
	cron.schedule(
		"0 * * * *",
		withoutOverlap("Printify order sync", async () => {
			console.log("Running scheduled task to fetch Printify orders");
			await axios.get(`${API_BASE_URL}/api/get-printify-orders`, {
				timeout: SCHEDULER_REQUEST_TIMEOUT_MS,
			});
			console.log("Orders Updated From Printify");
		}),
	);

	cron.schedule(
		"* * * * *",
		withoutOverlap("support-case inactivity close", async () => {
			const result = await closeInactiveSupportCases({ io });
			if (result?.closedCount > 0) {
				console.log(
					`Closed ${result.closedCount} inactive support case(s) after ${Math.round(
						result.idleMs / 60000,
					)} minutes of inactivity`,
				);
			}
		}),
	);
} else {
	console.log("Serene scheduled jobs are DISABLED by RUN_SERENE_SCHEDULERS=false");
}

const port = process.env.PORT || 8101;

server.listen(port, () => {
	console.log(`Server is running on port ${port}`);
});

// ===== SOCKET.IO EVENT HANDLING =====
io.on("connection", (socket) => {
	console.log("A user connected:", socket.id);

	/**
	 * Join a specific room (caseId)
	 */
	socket.on("joinRoom", ({ caseId }) => {
		if (caseId) {
			socket.join(caseId);
			console.log(`Socket ${socket.id} joined room: ${caseId}`);
		}
	});

	/**
	 * Leave the room (caseId) on command
	 */
	socket.on("leaveRoom", ({ caseId }) => {
		if (caseId) {
			socket.leave(caseId);
			console.log(`Socket ${socket.id} left room: ${caseId}`);
		}
	});

	/**
	 * Handle user typing events
	 */
	socket.on("typing", ({ caseId, user }) => {
		io.to(caseId).emit("typing", { caseId, user });
	});

	socket.on("stopTyping", ({ caseId, user }) => {
		io.to(caseId).emit("stopTyping", { caseId, user });
	});

	/**
	 * Send message - broadcast to the specific room
	 */
	socket.on("sendMessage", (messageData) => {
		const { caseId } = messageData;
		console.log(
			"sendMessage received on server -> broadcast to room",
			messageData,
		);
		io.to(caseId).emit("receiveMessage", messageData);
	});

	/**
	 * New Chat
	 */
	socket.on("newChat", (data) => {
		console.log("New chat data:", data);
		io.emit("newChat", data);
	});

	/**
	 * Delete message
	 */
	socket.on("deleteMessage", ({ caseId, messageId }) => {
		console.log(`Message deleted in case ${caseId}: ${messageId}`);
		io.to(caseId).emit("messageDeleted", { caseId, messageId });
	});

	/**
	 * Disconnection
	 */
	socket.on("disconnect", (reason) => {
		console.log(`A user disconnected: ${reason}`);
	});

	socket.on("connect_error", (error) => {
		console.error(`Connection error: ${error.message}`);
	});
});
