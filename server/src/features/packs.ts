/**
 * Pack sizes: a product counted in single units that can also be sold as a
 * pack, e.g. a walkie-talkie sold as a Pair (2 radios) at its own price.
 *
 * Stock is always counted in single units. Selling 1 Pair takes 2 out of stock.
 */
import type { Document } from "mongodb";

export type ProductPack = {
  name: string; // e.g. "Pair"
  size: number; // single units in one pack, e.g. 2
  price: number; // selling price of one pack (UGX)
};

const MAX_PACKS = 3;

/** Validates the packs sent from the product form. An empty list removes them. */
export function parsePacks(input: unknown): { ok: true; packs: ProductPack[] } | { ok: false; message: string } {
  if (input === undefined || input === null) return { ok: true, packs: [] };
  if (!Array.isArray(input)) return { ok: false, message: "Pack options must be a list." };
  if (input.length > MAX_PACKS) return { ok: false, message: `A product can have at most ${MAX_PACKS} pack options.` };

  const packs: ProductPack[] = [];
  const names = new Set<string>();
  for (const raw of input) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const size = item.size;
    const price = item.price;
    if (!name || name.length > 30) return { ok: false, message: "Each pack needs a name of up to 30 characters, e.g. Pair." };
    if (name.toLowerCase() === "single") return { ok: false, message: "\"Single\" is the product itself; give the pack another name, e.g. Pair." };
    if (names.has(name.toLowerCase())) return { ok: false, message: `The pack "${name}" is listed twice.` };
    if (typeof size !== "number" || !Number.isInteger(size) || size < 2 || size > 100) {
      return { ok: false, message: `The ${name} pack must hold between 2 and 100 single units.` };
    }
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0 || price > Number.MAX_SAFE_INTEGER) {
      return { ok: false, message: `The ${name} price must be zero or more.` };
    }
    names.add(name.toLowerCase());
    packs.push({ name, size, price });
  }
  return { ok: true, packs };
}

/** The pack on this product with this name (case ignored), or null. */
export function findPack(product: Document, packName: string): ProductPack | null {
  const packs = Array.isArray(product.packs) ? (product.packs as ProductPack[]) : [];
  const wanted = packName.trim().toLowerCase();
  return packs.find((pack) => String(pack.name).toLowerCase() === wanted) ?? null;
}
