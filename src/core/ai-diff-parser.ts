import type { AiCommitDraft } from "./types";

const MAX_EXCLUDE_PATTERNS = 50;
const MAX_EXCLUDE_PATTERN_LEN = 200;
const MAX_SUMMARY_LEN = 120;
const MAX_DESCRIPTION_LEN = 4000;
const MAX_RISK_ITEMS = 8;
const MAX_RISK_ITEM_LEN = 240;

/**
 * Pure, browser-safe parser for user-entered exclude patterns.
 * Accepts either a comma/newline-separated string or an array of strings.
 */
export function parseExcludePatterns(raw?: string | string[]): string[] {
  if (!raw) return [];
  const pieces = Array.isArray(raw) ? raw : raw.split(/[\r\n,]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of pieces) {
    const cleaned = piece.trim().replace(/\\/g, "/");
    if (!cleaned || cleaned.length > MAX_EXCLUDE_PATTERN_LEN) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_EXCLUDE_PATTERNS) break;
  }
  return out;
}

function sanitizeSingleLineSummary(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SUMMARY_LEN);
}

function extractJsonObjectText(raw: string): string | null {
  const fencedMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch && fencedMatch[1]) {
    const inner = fencedMatch[1].trim();
    if (inner.startsWith("{") && inner.endsWith("}")) {
      return inner;
    }
  }
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

function normalizeRiskLevel(value: unknown): "low" | "medium" | "high" {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (s === "low" || s === "medium" || s === "high") return s;
  return "medium";
}

/**
 * Pure, browser-safe parser for AI commit draft responses.
 * Always produces a draft-only object; callers must never auto-commit it.
 */
export function parseAiCommitDraftResponse(rawText: string): AiCommitDraft {
  const trimmed = (rawText || "").trim();
  const jsonCandidate = extractJsonObjectText(trimmed);
  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawRisks = Array.isArray(parsed.riskSummary) ? parsed.riskSummary : [];
        const riskSummary = rawRisks
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_RISK_ITEM_LEN))
          .filter(Boolean)
          .slice(0, MAX_RISK_ITEMS);
        const summary =
          typeof parsed.summary === "string" ? sanitizeSingleLineSummary(parsed.summary) : "";
        const description =
          typeof parsed.description === "string"
            ? parsed.description.replace(/\r\n/g, "\n").trim().slice(0, MAX_DESCRIPTION_LEN)
            : "";
        return {
          riskLevel: normalizeRiskLevel(parsed.riskLevel),
          riskSummary,
          summary,
          description,
          rawText: trimmed,
          parsedJson: true
        };
      }
    } catch {
      // Fall through to plain-text parsing
    }
  }

  const lines = trimmed.replace(/\r\n/g, "\n").split("\n");
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx < 0) {
    return {
      riskLevel: "medium",
      riskSummary: [],
      summary: "",
      description: "",
      rawText: trimmed,
      parsedJson: false
    };
  }
  const summary = sanitizeSingleLineSummary(lines[firstIdx]);
  const description = lines
    .slice(firstIdx + 1)
    .join("\n")
    .trim()
    .slice(0, MAX_DESCRIPTION_LEN);
  return {
    riskLevel: "medium",
    riskSummary: [],
    summary,
    description,
    rawText: trimmed,
    parsedJson: false
  };
}
