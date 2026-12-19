/**
 * SKU numbering.
 *
 * SKUs follow the pattern <STEM>-<NNNN>, where the stem is the first three
 * letters of the category (Metal Detectors -> MET, CCTV Cameras -> CCT).
 * This is the same rule the bulk import already uses, so the existing
 * catalogue (MET-0020, CCT-0012, WAL-0009...) carries on from where it is.
 *
 * Duplicate checks compare SKUs with spaces, dashes and other symbols removed
 * and in capitals, so "MD 001", "md-001" and "MD001" count as the same SKU.
 */
import { Router, type Request, type Response } from "express";
import type { Collection, Document, ObjectId } from "mongodb";
import { connectToDatabase } from "../db.js";
import { requireAuth } from "../authMiddleware.js";
import { cleanText, handleFailure } from "./common.js";

/** First three letters of the category, in capitals (padded with X). */
export function skuStem(category: string): string {
  const letters = category.toUpperCase().replace(/[^A-Z]/g, "");
  return (letters.slice(0, 3) || "ITM").padEnd(3, "X");
}

/** The form used for duplicate checks: capitals, letters and digits only. */
export function normalizeSku(sku: string): string {
  return sku.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatSku(stem: string, number: number): string {
  return `${stem}-${String(number).padStart(4, "0")}`;
}

/** Highest number already used after this stem (MET-0020 -> 20), or 0. */
export function lastNumberForStem(stem: string, skus: string[]): number {
  const pattern = new RegExp(`^${stem}-?(\\d+)$`);
  let highest = 0;
  for (const sku of skus) {
    const match = pattern.exec(sku.trim().toUpperCase());
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

/** The next `count` free SKUs after the highest one used for this stem. */
export function nextFreeSkus(stem: string, skus: string[], count: number): string[] {
  const taken = new Set(skus.map(normalizeSku));
  const out: string[] = [];
  let number = lastNumberForStem(stem, skus);
  while (out.length < count) {
    number += 1;
    const candidate = formatSku(stem, number);
    if (!taken.has(normalizeSku(candidate))) out.push(candidate);
  }
  return out;
}

/**
 * The product that already uses this SKU (ignoring spaces, dashes and case),
 * including archived products, or null. `excludeId` skips the product being edited.
 */
export async function findSkuConflict(
  products: Collection<Document>,
  sku: string,
  excludeId?: ObjectId,
): Promise<Document | null> {
  const wanted = normalizeSku(sku);
  if (!wanted) return null;
  const filter = excludeId ? { _id: { $ne: excludeId } } : {};
  const all = await products.find(filter, { projection: { sku: 1, name: 1 } }).toArray();
  return all.find((product) => normalizeSku(String(product.sku ?? "")) === wanted) ?? null;
}

const router = Router();

// GET /api/sku-suggestions?category=Metal%20Detectors
// -> { stem: "MET", last: "MET-0020", next: ["MET-0021", ...] }
router.get("/api/sku-suggestions", requireAuth, async (req: Request, res: Response) => {
  try {
    const category = cleanText(req.query.category, 80);
    if (!category) {
      res.json({ success: true, stem: "", last: null, next: [] });
      return;
    }
    const stem = skuStem(category);
    const db = await connectToDatabase();
    // Archived products keep their SKU, so they count as taken too.
    const docs = await db.collection("products").find({}, { projection: { sku: 1 } }).toArray();
    const skus = docs.map((doc) => String(doc.sku ?? ""));
    const lastNumber = lastNumberForStem(stem, skus);
    res.json({
      success: true,
      stem,
      last: lastNumber > 0 ? formatSku(stem, lastNumber) : null,
      next: nextFreeSkus(stem, skus, 5),
    });
  } catch (error) {
    handleFailure(res, "Could not work out the next SKU", error);
  }
});

export default router;
