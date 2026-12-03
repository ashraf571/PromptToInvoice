import express from "express";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import prisma from "../config/db.js";
import { requireUserOrGuest } from "../middleware/requireAuth.js";
import { aiIpLimiter, aiSessionLimiter } from "../middleware/rateLimit.js";

dotenv.config();

const aiInvoiceRouter = express.Router();
const MAX_PROMPT_CHARS = Number(process.env.AI_MAX_PROMPT_CHARS || 4000);

// All AI endpoints require either a logged-in user JWT or a verified guest session token
aiInvoiceRouter.use(requireUserOrGuest);

const API_KEY = process.env.GEMINI_API_KEY;

if (!API_KEY) {
  console.warn("No Gemini API key found in .env");
}

const ai = new GoogleGenAI({ apiKey: API_KEY });

// Use only valid/current model names you want to try
const MODEL_CANDIDATES = [
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-flash-latest",
];

function buildInvoicePrompt(promptText) {
  const invoiceTemplate = {
    invoiceNumber: `INV-${Math.floor(Math.random() * 9000) + 1000}`,
    issueDate: new Date().toISOString().slice(0, 10),
    dueDate: "",
    fromBusinessName: "",
    fromEmail: "",
    fromAddress: "",
    fromPhone: "",
    client: {
      name: "",
      email: "",
      address: "",
      phone: "",
    },
    items: [
      {
        id: "1",
        description: "",
        qty: 1,
        unitPrice: 0,
      },
    ],
    taxPercent: 0,
    notes: "",
  };

  return `
You are an invoice generation assistant.

Task:
- Analyze the user's input text.
- Produce a valid JSON object only.
- Do not return markdown.
- Do not return code fences.
- Do not return explanations.
- The JSON must include all fields from the schema below, even if empty.
- Dates must be in YYYY-MM-DD format.
- qty, unitPrice, and taxPercent must be numbers.

Schema:
${JSON.stringify(invoiceTemplate, null, 2)}

User input:
${promptText}

Return JSON only.
`;
}

function extractTextFromResponse(response) {
  if (!response) return null;

  if (typeof response.text === "string" && response.text.trim()) {
    return response.text.trim();
  }

  if (Array.isArray(response.candidates)) {
    for (const candidate of response.candidates) {
      const parts = candidate?.content?.parts;
      if (Array.isArray(parts)) {
        const joined = parts
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n")
          .trim();

        if (joined) return joined;
      }
    }
  }

  try {
    return JSON.stringify(response);
  } catch {
    return String(response);
  }
}

function classifyGeminiError(err) {
  const raw =
    err?.message ||
    err?.error?.message ||
    err?.response?.data?.error?.message ||
    JSON.stringify(err);

  const text = String(raw);

  if (
    text.includes("reported as leaked") ||
    text.includes("PERMISSION_DENIED")
  ) {
    return {
      type: "LEAKED_KEY",
      message:
        "Your Gemini API key was reported as leaked or is blocked. Create a new API key and replace the old one in .env.",
    };
  }

  if (
    text.includes("RESOURCE_EXHAUSTED") ||
    text.includes("quota") ||
    text.includes("429")
  ) {
    return {
      type: "QUOTA_EXCEEDED",
      message:
        "Gemini quota exceeded for this project/key. Check Google AI Studio quota and billing.",
    };
  }

  if (
    text.includes("NOT_FOUND") ||
    text.includes("not found for API version") ||
    text.includes("is not found")
  ) {
    return {
      type: "MODEL_NOT_FOUND",
      message: "The configured Gemini model name is invalid or unavailable.",
    };
  }

  if (text.includes("API key not valid") || text.includes("invalid API key")) {
    return {
      type: "INVALID_KEY",
      message: "Gemini API key is invalid.",
    };
  }

  return {
    type: "UNKNOWN",
    message: text,
  };
}

async function tryGenerateWithModel(modelName, prompt) {
  const response = await ai.models.generateContent({
    model: modelName,
    contents: prompt,
  });

  const text = extractTextFromResponse(response);

  if (!text || !text.trim()) {
    throw new Error(`Empty text returned from model ${modelName}`);
  }

  return { text: text.trim(), modelName };
}

function extractJsonObject(text) {
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");

  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  return text.slice(firstBrace, lastBrace + 1);
}

aiInvoiceRouter.post("/generate", aiIpLimiter, aiSessionLimiter, async (req, res) => {
  try {
    if (!API_KEY) {
      return res.status(500).json({
        success: false,
        message: "Server configuration failed: no Gemini API key found.",
      });
    }

    const { prompt } = req.body || {};
    const trimmedPrompt = typeof prompt === "string" ? prompt.trim() : "";

    if (!trimmedPrompt) {
      return res.status(400).json({
        success: false,
        message: "Prompt text is required.",
      });
    }

    if (trimmedPrompt.length > MAX_PROMPT_CHARS) {
      return res.status(413).json({
        success: false,
        errorType: "PROMPT_TOO_LONG",
        message: `Prompt is too long. Maximum allowed length is ${MAX_PROMPT_CHARS} characters.`,
      });
    }

    // Enforce per-session AI generation limit for guest users
    const isGuest = req.actor?.type === "guest";
    let guestSession = isGuest ? req.guestSession : null;

    if (isGuest) {
      if (guestSession.aiGenerationsUsed >= guestSession.aiGenerationLimit) {
        return res.status(429).json({
          success: false,
          errorType: "GUEST_LIMIT_REACHED",
          message: `You have reached the free guest limit of ${guestSession.aiGenerationLimit} AI-generated invoices. Sign up for a free account to continue.`,
          usage: {
            used: guestSession.aiGenerationsUsed,
            limit: guestSession.aiGenerationLimit,
            remaining: 0,
          },
        });
      }
    }

    const fullPrompt = buildInvoicePrompt(trimmedPrompt);

    let lastError = null;
    let lastText = null;
    let usedModel = null;
    let fatalError = null;

    for (const modelName of MODEL_CANDIDATES) {
      try {
        const result = await tryGenerateWithModel(modelName, fullPrompt);
        lastText = result.text;
        usedModel = result.modelName;
        break;
      } catch (err) {
        const classified = classifyGeminiError(err);

        console.warn(`Model ${modelName} failed:`, classified.message);

        lastError = err;

        // Stop immediately for key problems
        if (
          classified.type === "LEAKED_KEY" ||
          classified.type === "INVALID_KEY"
        ) {
          fatalError = classified;
          break;
        }

        // For quota/model issues, try next model
        continue;
      }
    }

    if (fatalError) {
      return res.status(502).json({
        success: false,
        message: fatalError.message,
        errorType: fatalError.type,
      });
    }

    if (!lastText) {
      const classified = classifyGeminiError(lastError);

      return res.status(502).json({
        success: false,
        message: "AI generation failed.",
        errorType: classified.type,
        detail: classified.message,
      });
    }

    const jsonText = extractJsonObject(lastText);

    if (!jsonText) {
      return res.status(502).json({
        success: false,
        message: "AI returned malformed response: no JSON object found.",
        model: usedModel,
        raw: lastText,
      });
    }

    let data;
    try {
      data = JSON.parse(jsonText);
    } catch (parseErr) {
      console.error("Failed to parse JSON from AI response:", parseErr);

      return res.status(502).json({
        success: false,
        message: "AI returned invalid JSON.",
        model: usedModel,
        raw: lastText,
      });
    }

    let usage = null;
    if (isGuest && guestSession) {
      // Atomically increment only if still under limit and not revoked
      const inc = await prisma.guestSession.updateMany({
        where: {
          id: guestSession.id,
          revokedAt: null,
          aiGenerationsUsed: { lt: guestSession.aiGenerationLimit },
        },
        data: {
          aiGenerationsUsed: { increment: 1 },
        },
      });

      if (inc.count === 0) {
        return res.status(429).json({
          success: false,
          errorType: "GUEST_LIMIT_REACHED",
          message: `You have reached the free guest limit of ${guestSession.aiGenerationLimit} AI-generated invoices. Sign up for a free account to continue.`,
          usage: {
            used: guestSession.aiGenerationLimit,
            limit: guestSession.aiGenerationLimit,
            remaining: 0,
          },
        });
      }

      const nextUsed = guestSession.aiGenerationsUsed + 1;
      usage = {
        used: nextUsed,
        limit: guestSession.aiGenerationLimit,
        remaining: Math.max(0, guestSession.aiGenerationLimit - nextUsed),
      };
    }

    return res.status(200).json({
      success: true,
      model: usedModel,
      data,
      ...(usage ? { usage } : {}),
    });
  } catch (err) {
    console.error("AI invoice generation error:", err);

    return res.status(500).json({
      success: false,
      message: "Internal server error during AI invoice generation.",
      detail: err?.message || String(err),
    });
  }
});

export default aiInvoiceRouter;
