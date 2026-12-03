import express from "express";
import {
  createGuestSession,
  getGuestSession,
  revokeGuestSession,
  migrateGuestToUser,
} from "../controllers/guestController.js";
import { requireAuth } from "../middleware/requireAuth.js";
import {
  guestSessionCreateLimiter,
  verifyBotProtection,
} from "../middleware/rateLimit.js";

const guestRouter = express.Router();

guestRouter.post(
  "/session",
  guestSessionCreateLimiter,
  verifyBotProtection,
  createGuestSession
);
guestRouter.get("/session", getGuestSession);
guestRouter.delete("/session", revokeGuestSession);
guestRouter.post("/migrate", requireAuth, migrateGuestToUser);

export default guestRouter;

