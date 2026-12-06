import { expect, type Page } from "@playwright/test";

export interface ForbiddenPattern {
  label: string;
  regex: RegExp;
}

/**
 * #4 / T35: Product pages must never expose cryptographic, protocol, or backend
 * internals in visible text.
 */
export const FORBIDDEN_VISIBLE_PATTERNS: readonly ForbiddenPattern[] = [
  { label: "16+ hex run", regex: /\b[0-9a-f]{16,}\b/i },
  { label: "SHA", regex: /\bSHA(?:[- ]?\d+)?\b/i },
  { label: "Ed25519", regex: /\bEd25519\b/i },
  { label: "ML-DSA", regex: /\bML-DSA(?:-\d+)?\b/i },
  { label: "WebAuthn", regex: /\bWebAuthn\b/i },
  { label: "JWT", regex: /\bJWT\b/i },
  { label: "token", regex: /\btoken\b/i },
  { label: "ledger", regex: /\bledger\b/i },
  { label: "hash", regex: /\bhash(?:es|ed|ing)?\b/i },
  { label: "chain", regex: /\bchain(?:ed|ing)?\b/i },
  { label: "nonce", regex: /\bnonce\b/i },
  { label: "session", regex: /\bsession\b/i },
  { label: "r =", regex: /\br\s*=/i },
];

export function findBackendLeaks(visibleText: string): string[] {
  const leaks: string[] = [];
  for (const { label, regex } of FORBIDDEN_VISIBLE_PATTERNS) {
    const match = regex.exec(visibleText);
    if (match) {
      const start = Math.max(0, match.index - 24);
      const end = Math.min(visibleText.length, match.index + match[0].length + 24);
      const excerpt = visibleText.slice(start, end).replace(/\s+/g, " ").trim();
      leaks.push(`${label} ("${match[0]}" in "...${excerpt}...")`);
    }
  }
  return leaks;
}

/**
 * Reads `document.body.innerText` on a product page and asserts that zero D-018
 * forbidden backend terms or 16+ hex runs are visible to the user.
 */
export async function assertBackendInvisible(page: Page, contextLabel: string): Promise<void> {
  const visibleText = await page.evaluate(() => document.body.innerText);
  const leaks = findBackendLeaks(visibleText);
  expect(
    leaks,
    `Expected zero backend details in visible text on ${contextLabel}, found: ${leaks.join("; ")}`,
  ).toEqual([]);
}
