import express from "express";
import cors from "cors";
import "dotenv/config";
import { connectDB } from "./config/db.js";
import path from "path";
import authRouter from "./routes/authRouter.js";
import guestRouter from "./routes/guestRouter.js";
import invoiceRouter from "./routes/invoiceRouter.js";
import businessProfileRouter from "./routes/businessProfileRouter.js";
import aiInvoiceRouter from "./routes/aiInvoiceRouter.js";
import { startGuestCleanupScheduler } from "./services/guestCleanup.js";

const app = express();
const port = Number(process.env.PORT || 4000);
const frontendOrigin = process.env.FRONTEND_URL || "http://localhost:5173";

// MIDDLEWARE
app.use(
  cors({
    origin: frontendOrigin,
    credentials: true,
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Guest-Token",
      "X-Captcha-Token",
    ],
  }),
);
app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ limit: "20mb", extended: true }));

// DB & Guest Cleanup Scheduler
connectDB().then(() => {
  startGuestCleanupScheduler();
});

// ROUTES
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

app.use("/api/auth", authRouter);
app.use("/api/guest", guestRouter);
app.use("/api/invoices", invoiceRouter); // plural
app.use("/api/businessProfile", businessProfileRouter);
app.use("/api/ai", aiInvoiceRouter);

app.get("/", (req, res) => {
  res.send("API WORKING");
});

app.listen(port, () => {
  console.log(`Server Started on http://localhost:${port}`);
});
