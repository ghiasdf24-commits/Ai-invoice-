import express from "express";
import dotenv from "dotenv";
import { requireAuth } from "../middleware/requireAuth.js";

dotenv.config();

const aiInvoiceRouter = express.Router();
aiInvoiceRouter.use(requireAuth);

// This exact model worked in your curl test
const MODEL_CANDIDATES = [
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
];

function getApiKey() {
  return (process.env.GEMINI_API_KEY || "").trim();
}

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

function extractTextFromCandidates(json) {
  const candidates = json?.candidates;
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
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
  return null;
}

function extractJsonObject(text) {
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }
  return text.slice(firstBrace, lastBrace + 1);
}

async function callGemini(modelName, prompt, apiKey) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
      }),
      signal: controller.signal,
    });

    const json = await res.json().catch(() => null);

    if (!res.ok) {
      const errMsg =
        json?.error?.message ||
        `Gemini HTTP ${res.status} for model ${modelName}`;
      const err = new Error(errMsg);
      err.status = res.status;
      err.raw = json;
      throw err;
    }

    const text = extractTextFromCandidates(json);
    if (!text || !text.trim()) {
      throw new Error(`Empty response from model ${modelName}`);
    }
    return text.trim();
  } finally {
    clearTimeout(timeout);
  }
}

aiInvoiceRouter.post("/generate", async (req, res) => {
  try {
    const apiKey = getApiKey();
    if (!apiKey) {
      return res.status(500).json({
        success: false,
        message: "No Gemini API key found in backend/.env.",
      });
    }

    const { prompt } = req.body || {};
    if (!prompt || !String(prompt).trim()) {
      return res.status(400).json({
        success: false,
        message: "Prompt text is required.",
      });
    }

    const fullPrompt = buildInvoicePrompt(String(prompt).trim());

    let lastError = null;
    let lastText = null;
    let usedModel = null;

    for (const modelName of MODEL_CANDIDATES) {
      try {
        const text = await callGemini(modelName, fullPrompt, apiKey);
        lastText = text;
        usedModel = modelName;
        break;
      } catch (err) {
        console.warn(`Model ${modelName} failed:`, err.message);
        lastError = err;

        // Stop immediately if key is invalid/leaked
        const msg = String(err.message || "");
        if (
          msg.includes("API key not valid") ||
          msg.includes("API_KEY_INVALID") ||
          msg.includes("PERMISSION_DENIED") ||
          msg.includes("reported as leaked")
        ) {
          return res.status(502).json({
            success: false,
            message: msg,
          });
        }
        // Otherwise try next model
      }
    }

    if (!lastText) {
      return res.status(502).json({
        success: false,
        message: lastError?.message || "AI generation failed.",
      });
    }

    const jsonText = extractJsonObject(lastText);
    if (!jsonText) {
      return res.status(502).json({
        success: false,
        message: "AI returned malformed response (no JSON found).",
        raw: lastText,
      });
    }

    let data;
    try {
      data = JSON.parse(jsonText);
    } catch (parseErr) {
      return res.status(502).json({
        success: false,
        message: "AI returned invalid JSON.",
        raw: lastText,
      });
    }

    return res.status(200).json({
      success: true,
      model: usedModel,
      data,
    });
  } catch (err) {
    console.error("AI generation error:", err);
    return res.status(500).json({
      success: false,
      message: err?.message || "Internal server error",
    });
  }
});

export default aiInvoiceRouter;