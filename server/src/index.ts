
/**
 * MS Security Systems POS — Express API
 *
 * Responsibilities:
 * 1. Connect to MongoDB.
 * 2. Provide health checks.
 * 3. Manage business settings and the company logo.
 * 4. Manage products.
 * 5. Record stock adjustments and maintain adjustment history.
 * 6. Process POS sales, deduct stock atomically, and store receipts.
 *
 * Collections:
 * - products
 * - stock_adjustments
 * - settings
 * - sales
 */

import "dotenv/config";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import cors from "cors";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";
import { ObjectId, type Document } from "mongodb";
import { client, connectToDatabase } from "./db.js";
import { requireAuth, requireRole } from "./authMiddleware.js";

import session from "express-session";
import MongoStore from "connect-mongo";
import helmet from "helmet";
import authRoutes, { configureAuthDatabase } from "./authRoutes.js";

import userRoutes, { configureUserRoutesDatabase } from "./userRoutes.js";
import activityRoutes, { activityLogger } from "./features/activity.js";
import quotationRoutes from "./features/quotations.js";
import paymentRoutes from "./features/payments.js";
import jobRoutes from "./features/jobs.js";
import serialRoutes from "./features/serials.js";
import supplierRoutes from "./features/suppliers.js";
import expenseRoutes from "./features/expenses.js";
import productPhotoRoutes from "./features/productPhotos.js";
import productImportRoutes from "./features/productImport.js";
import skuRoutes, { findSkuConflict } from "./features/sku.js";
import { findPack, parsePacks, type ProductPack } from "./features/packs.js";
import publicRoutes from "./features/public.js";
import websiteOrderRoutes from "./features/websiteOrders.js";
import { runRenameMigration, snapshotFromSettings } from "./features/businessSnapshot.js";
import productWebsiteRoutes, {
  hasWebsiteFields,
  parseWebsiteFields,
  WEBSITE_DEFAULTS,
  type GalleryPhoto,
  type ProductSpec,
} from "./features/productWebsite.js";
import backupRoutes from "./features/backup.js";
const app = express();
app.set('trust proxy', 1);

// The POS is for staff only: tell search engines never to list any of its pages or API answers.
// (The public website has its own address and is meant to be found.)
app.use((_req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});
const port = Number(process.env.PORT) || 5000;

// ---------------------------------------------------------
// 1. MIDDLEWARE AND CONFIGURATION
// ---------------------------------------------------------

// Allow the frontend to call this API from local development
// and from the deployed frontend configured in CLIENT_URL.

const allowedOrigins = [
  process.env.CLIENT_URL,
  // The app's own address on Render (set automatically by Render), used now
  // that the server also serves the app itself.
  process.env.RENDER_EXTERNAL_URL,
  process.env.APP_URL,
  // The public website (e.g. https://mshomesecurity.co.ug), for its read-only /api/public calls.
  process.env.WEBSITE_URL,
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "http://localhost:5176",
].filter((origin): origin is string => Boolean(origin));

app.use(
  cors({
    origin(origin, callback) {
      const isLocalDevelopmentOrigin =
        process.env.NODE_ENV !== "production" &&
        /^http:\/\/localhost:\d+$/.test(origin || "");

      // Vercel preview deployments of this project get their own URLs.
      const isVercelPreviewOrigin =
        /^https:\/\/ms-home-security-[a-z0-9-]+-btljoel97-2713s-projects\.vercel\.app$/.test(
          origin || "",
        );

      // The website's Vercel review links (ms-home-security-website…vercel.app).
      const isWebsitePreviewOrigin =
        /^https:\/\/ms-home-security-website[a-z0-9-]*\.vercel\.app$/.test(origin || "");

      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        isLocalDevelopmentOrigin ||
        isVercelPreviewOrigin ||
        isWebsitePreviewOrigin
      ) {
        callback(null, true);
        return;
      }

      callback(new Error(`CORS blocked origin: ${origin}`));
    },
    credentials: true,
  }),
);

// Security headers. The content policy allows what the app really uses:
// its own files, product photos and the logo from Cloudinary, generated PDFs
// (blob:), and the installable-app service worker.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'", "https://res.cloudinary.com"],
        frameSrc: ["'self'", "blob:", "data:"],
        workerSrc: ["'self'", "blob:"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
      },
    },
  }),
);

const sessionSecret = process.env.SESSION_SECRET;

if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error("SESSION_SECRET must be at least 32 characters long.");
}

app.use(
  session({
    name: "mspos.sid",
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({
      clientPromise: client.connect().then(() => client),
      dbName: process.env.DB_NAME || "ms_home_security_pos",
      collectionName: "sessions",
      ttl: 8 * 60 * 60,
    }),
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      maxAge: 8 * 60 * 60 * 1000,
    },
  }),
);



// Parse JSON request bodies. The size limit helps prevent oversized payloads.
app.use(express.json({ limit: "1mb" }));

// Record every successful change (who, what, when) in the activity log.
app.use(activityLogger);

// Configure Cloudinary for company-logo uploads.
// Keep credentials in server/.env; never expose them in the frontend.
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Keep uploaded images in memory until they are sent to Cloudinary.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, callback) {
    if (!file.mimetype.startsWith("image/")) {
      callback(new Error("Only image files are allowed."));
      return;
    }

    callback(null, true);
  },
});

// ---------------------------------------------------------
// 2. SHARED TYPES AND HELPERS
// ---------------------------------------------------------

type AdjustmentType =
  | "Stock received"
  | "Stock issued"
  | "Damaged stock"
  | "Lost stock"
  | "Stock correction";

type ProductDocument = {
  name: string;
  sku: string;
  category: string;
  brand: string;
  costPrice: number;
  sellingPrice: number;
  quantity: number;
  reorderLevel: number;
  active: boolean;
  // Optional packs, e.g. a Pair of radios; stock is still counted in single units.
  packs?: ProductPack[];
  createdAt: Date;
  updatedAt: Date;
  // Website details (optional; see features/productWebsite.ts).
  imageUrl?: string;
  model?: string;
  subcategory?: string;
  series?: string;
  description?: string;
  features?: string[];
  specs?: ProductSpec[];
  gallery?: GalleryPhoto[];
  showOnWebsite?: boolean;
  featured?: boolean;
};

type AdjustmentDocument = {
  productId: ObjectId;
  productName: string;
  sku: string;
  type: AdjustmentType;
  quantity: number;
  previousQuantity: number;
  newQuantity: number;
  change: number;
  reason: string;
  reference: string;
  createdAt: Date;
};

const adjustmentTypes: AdjustmentType[] = [
  "Stock received",
  "Stock issued",
  "Damaged stock",
  "Lost stock",
  "Stock correction",
];

// Every field the Settings page can save. Fields not listed here are ignored,
// so this list must match the Settings page.
const defaultSettings = {
  businessName: "MS Security Systems Ltd",
  businessEmail: "",
  businessPhone: "",
  businessAddress: "",
  phone: "",
  phone2: "",
  phone3: "",
  email: "",
  address: "",
  currency: "UGX",
  country: "Uganda",
  timezone: "Africa/Kampala",
  dateFormat: "DD/MM/YYYY",
  invoicePrefix: "INV",
  receiptPrefix: "REC",
  quotePrefix: "QUO",
  quotationValidityDays: "30",
  paymentTerms: "",
  lowStockThreshold: "5",
  defaultUnit: "Pieces",
  taxEnabled: false,
  taxLabel: "Tax",
  taxRate: "0",
  bankName: "",
  bankAccountName: "",
  bankAccountNumber: "",
  bankBranch: "",
  mtnRegisteredName: "",
  mtnPaymentNumber: "",
  airtelRegisteredName: "",
  airtelPaymentNumber: "",
  warrantyDuration: "6 months",
  termsAndConditions: "",
  logoUrl: "",
  // Website (shown on the public site; see features/public.ts)
  whatsappNumber: "",
  openingHours: "",
  mapLink: "",
  facebookUrl: "",
  instagramUrl: "",
  tiktokUrl: "",
  installationTerms: "",
  orderAlertEmail: "",
  orderAlertWhatsapp: "",
};

type BusinessSettingsDocument = Document & {
  _id: string;
};

// Convert a MongoDB document into a frontend-friendly object.
// MongoDB uses _id; the React pages can use id.
function serializeProduct(product: Document) {
  return {
    ...product,
    id: String(product._id),
    _id: String(product._id),
  };
}

function isNonNegativeNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
  );
}

function isPositiveInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0
  );
}

// Validate a route ID before converting it to a MongoDB ObjectId.
// Express route parameters may be undefined, depending on the type definitions.
function getProductId(
  id: string | string[] | undefined
): ObjectId | null {
  const value = Array.isArray(id) ? id[0] : id;

  if (typeof value !== "string" || !ObjectId.isValid(value)) {
    return null;
  }

  return new ObjectId(value);
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// Authentication endpoints: login, logout, current user and initial setup.
app.use("/api/auth", authRoutes);
  app.use("/api/users", userRoutes);

// ---------------------------------------------------------
// 3. HEALTH CHECKS
// ---------------------------------------------------------

// GET /api/health
// Confirms that the Express server is running.
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    success: true,
    message: "MS Security Systems POS API is running.",
  });
});

// GET /api/db-health
// Confirms that the API can reach MongoDB.
app.get("/api/db-health", async (_req: Request, res: Response) => {
  try {
    const db = await connectToDatabase();
    await db.command({ ping: 1 });

    res.json({
      success: true,
      message: "MongoDB connection is healthy.",
      database: db.databaseName,
    });
  } catch (error) {
    console.error("Database health check failed:", error);

    res.status(503).json({
      success: false,
      message: "MongoDB is unavailable.",
    });
  }
});

// ---------------------------------------------------------
// 4. BUSINESS SETTINGS
// ---------------------------------------------------------

// GET /api/settings
// Returns saved settings merged with defaults for missing fields.
app.get(
  "/api/settings",
  requireAuth,
  async (_req: Request, res: Response) => {
  try {
    const db = await connectToDatabase();

    const savedSettings = await db
      .collection<BusinessSettingsDocument>("settings")
      .findOne({ _id: "business" });

    res.json({
      success: true,
      settings: {
        ...defaultSettings,
        ...(savedSettings ?? {}),
        _id: undefined,
      },
    });
  } catch (error) {
    console.error("Could not fetch settings:", error);

    res.status(500).json({
      success: false,
      message: "Could not fetch business settings.",
    });
  }
},
);

// PUT /api/settings
// Updates only known settings keys rather than accepting arbitrary fields.
app.put("/api/settings", requireAuth,
  async (req: Request, res: Response) => {
  try {
    if (
      !req.body ||
      typeof req.body !== "object" ||
      Array.isArray(req.body)
    ) {
      res.status(400).json({
        success: false,
        message: "A settings object is required.",
      });
      return;
    }

    const allowedKeys = Object.keys(defaultSettings);
    const updates: Record<string, unknown> = {};

    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) {
        updates[key] = req.body[key];
      }
    }

    if (Object.keys(updates).length === 0) {
      res.status(400).json({
        success: false,
        message: "No supported settings were provided.",
      });
      return;
    }

    const db = await connectToDatabase();

    await db.collection<BusinessSettingsDocument>("settings").updateOne(
      { _id: "business" },
      {
        $set: {
          ...updates,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );

    const savedSettings = await db
      .collection<BusinessSettingsDocument>("settings")
      .findOne({ _id: "business" });

    res.json({
      success: true,
      settings: {
        ...defaultSettings,
        ...(savedSettings ?? {}),
        _id: undefined,
      },
    });
  } catch (error) {
    console.error("Could not update settings:", error);

    res.status(500).json({
      success: false,
      message: "Could not update business settings.",
    });
  }
},
);

// POST /api/settings/logo
// Uploads the business logo to Cloudinary and saves its URL in MongoDB.
app.post("/api/settings/logo", requireAuth,
  upload.single("logo"),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        res.status(400).json({
          success: false,
          message: "Select an image file to upload.",
        });
        return;
      }

      if (
        !process.env.CLOUDINARY_CLOUD_NAME ||
        !process.env.CLOUDINARY_API_KEY ||
        !process.env.CLOUDINARY_API_SECRET
      ) {
        res.status(500).json({
          success: false,
          message: "Cloudinary is not configured on the server.",
        });
        return;
      }

      // Cloudinary upload_stream accepts the image buffer from Multer.
      const logoUrl = await new Promise<string>((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: "ms-home-security-pos",
            resource_type: "image",
          },
          (error, result) => {
            if (error || !result) {
              reject(error ?? new Error("Cloudinary returned no result."));
              return;
            }

            resolve(result.secure_url);
          }
        );

        stream.end(req.file!.buffer);
      });

      const db = await connectToDatabase();

      await db.collection<BusinessSettingsDocument>("settings").updateOne(
        { _id: "business" },
        {
          $set: {
            logoUrl,
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      );

      res.json({
        success: true,
        logoUrl,
        message: "Business logo uploaded successfully.",
      });
    } catch (error) {
      console.error("Logo upload failed:", error);

      res.status(500).json({
        success: false,
        message: "Logo upload failed.",
      });
    }
  }
);

// Require an authenticated session for all product operations,
// including product details and stock adjustment history.
app.use("/api/products", requireAuth);

// ---------------------------------------------------------
// 5. PRODUCTS API
// ---------------------------------------------------------

// GET /api/products
// Returns active products. Add ?includeInactive=true to include archived ones.
app.get("/api/products", async (req: Request, res: Response) => {
  try {
    const db = await connectToDatabase();
    const includeInactive = req.query.includeInactive === "true";

    const filter = includeInactive ? {} : { active: { $ne: false } };

    const products = await db
      .collection<ProductDocument>("products")
      .find(filter)
      .sort({ name: 1 })
      .toArray();

    res.json({
      success: true,
      products: products.map((product) => serializeProduct(product)),
      count: products.length,
    });
  } catch (error) {
    console.error("Could not fetch products:", error);

    res.status(500).json({
      success: false,
      message: "Could not fetch products.",
    });
  }
});

// GET /api/products/:id
// Fetches one product by its MongoDB ID.
app.get("/api/products/:id", async (req: Request, res: Response) => {
  try {
    const productId = getProductId(req.params.id);

    if (!productId) {
      res.status(400).json({
        success: false,
        message: "Invalid product ID.",
      });
      return;
    }

    const db = await connectToDatabase();

    const product = await db
      .collection<ProductDocument>("products")
      .findOne({ _id: productId });

    if (!product) {
      res.status(404).json({
        success: false,
        message: "Product not found.",
      });
      return;
    }

    res.json({
      success: true,
      product: serializeProduct(product),
    });
  } catch (error) {
    console.error("Could not fetch product:", error);

    res.status(500).json({
      success: false,
      message: "Could not fetch product.",
    });
  }
});

// POST /api/products
// Creates a product. SKU is normalized to uppercase and must be unique.
app.post("/api/products", requireAuth,
  async (req: Request, res: Response) => {
  try {
    const name = cleanString(req.body?.name);
    const sku = cleanString(req.body?.sku).toUpperCase();
    const category = cleanString(req.body?.category);
    const brand = cleanString(req.body?.brand);

    const costPrice = req.body?.costPrice;
    const sellingPrice = req.body?.sellingPrice;
    const quantity = req.body?.quantity ?? req.body?.stock ?? 0;
    const reorderLevel = req.body?.reorderLevel ?? 5;

    if (!name || !sku || !category) {
      res.status(400).json({
        success: false,
        message: "Product name, SKU and category are required.",
      });
      return;
    }

    const website = parseWebsiteFields(req.body);
    if (!website.ok) {
      res.status(400).json({ success: false, message: website.message });
      return;
    }

    const packsResult = parsePacks(req.body?.packs);
    if (!packsResult.ok) {
      res.status(400).json({ success: false, message: packsResult.message });
      return;
    }

    if (
      !isNonNegativeNumber(costPrice) ||
      !isNonNegativeNumber(sellingPrice) ||
      !isNonNegativeNumber(quantity) ||
      !isNonNegativeNumber(reorderLevel)
    ) {
      res.status(400).json({
        success: false,
        message:
          "Prices, quantity and reorder level must be non-negative numbers.",
      });
      return;
    }

    if (
      !Number.isInteger(quantity) ||
      !Number.isInteger(reorderLevel)
    ) {
      res.status(400).json({
        success: false,
        message: "Stock quantity and reorder level must be whole numbers.",
      });
      return;
    }

    const db = await connectToDatabase();
    const products = db.collection<ProductDocument>("products");

    // A duplicate SKU would make stock and sales records ambiguous.
    // "MD 001", "md-001" and "MD001" count as the same SKU.
    const existingProduct = await findSkuConflict(db.collection("products"), sku);

    if (existingProduct) {
      res.status(409).json({
        success: false,
        message: `SKU "${sku}" is already used by ${existingProduct.name || "another product"} (${existingProduct.sku}). Choose the next number.`,
      });
      return;
    }

    const now = new Date();

    const newProduct: ProductDocument = {
      name,
      sku,
      category,
      brand,
      costPrice,
      sellingPrice,
      quantity,
      reorderLevel,
      active: true,
      packs: packsResult.packs,
      ...WEBSITE_DEFAULTS,
      ...website.fields,
      createdAt: now,
      updatedAt: now,
    };

    const result = await products.insertOne(newProduct);

    // Record opening stock so initial quantities have an audit trail.
    if (quantity > 0) {
      const openingAdjustment: AdjustmentDocument = {
        productId: result.insertedId,
        productName: name,
        sku,
        type: "Stock received",
        quantity,
        previousQuantity: 0,
        newQuantity: quantity,
        change: quantity,
        reason: "Opening stock",
        reference: "",
        createdAt: now,
      };

      await db
        .collection<AdjustmentDocument>("stock_adjustments")
        .insertOne(openingAdjustment);
    }

    res.status(201).json({
      success: true,
      message: "Product created successfully.",
      product: serializeProduct({
        _id: result.insertedId,
        ...newProduct,
      }),
    });
  } catch (error) {
    // Handles a duplicate-key error if a unique SKU index is added.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000
    ) {
      res.status(409).json({
        success: false,
        message: "That SKU already exists.",
      });
      return;
    }

    console.error("Could not create product:", error);

    res.status(500).json({
      success: false,
      message: "Could not create product.",
    });
  }
});

// PUT /api/products/:id
// Updates product details, not quantity.
// All stock changes must go through the adjustment endpoint.
// DELETE /api/products/:id
// A product that was never sold, quoted, received or registered (e.g. a
// double entry) is deleted completely. One that appears in past records is
// archived instead (hidden from Products and the till) so old receipts,
// invoices and reports stay correct.
app.delete("/api/products/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const productId = getProductId(req.params.id);
    if (!productId) {
      res.status(400).json({ success: false, message: "Invalid product ID." });
      return;
    }
    const db = await connectToDatabase();
    const product = await db.collection<ProductDocument>("products").findOne({ _id: productId });
    if (!product) {
      res.status(404).json({ success: false, message: "Product not found." });
      return;
    }

    const id = String(productId);
    const [sales, quotations, receipts, serials] = await Promise.all([
      db.collection("sales").countDocuments({ "items.productId": { $in: [productId, id] } }),
      db.collection("quotations").countDocuments({ "items.productId": id }),
      db.collection("stock_receipts").countDocuments({ "items.productId": id }),
      db.collection("serials").countDocuments({ productId: id }),
    ]);

    if (sales + quotations + receipts + serials > 0) {
      await db.collection<ProductDocument>("products").updateOne(
        { _id: productId },
        { $set: { active: false, updatedAt: new Date() } },
      );
      res.json({
        success: true,
        archived: true,
        message: `${product.name} is used in past records (${[
          sales && `${sales} sale(s)`,
          quotations && `${quotations} quotation(s)`,
          receipts && `${receipts} delivery(ies)`,
          serials && `${serials} serial number(s)`,
        ].filter(Boolean).join(", ")}), so it was archived: hidden from Products and the till, with its history kept.`,
      });
      return;
    }

    await db.collection("products").deleteOne({ _id: productId });
    await db.collection("stock_adjustments").deleteMany({ productId });
    const publicId = (product as ProductDocument & { imagePublicId?: string }).imagePublicId;
    if (publicId) cloudinary.uploader.destroy(publicId).catch(() => undefined);
    res.json({ success: true, archived: false, message: `${product.name} was deleted.` });
  } catch (error) {
    console.error("Delete product error:", error);
    res.status(500).json({ success: false, message: "Could not delete the product." });
  }
});

app.put("/api/products/:id", requireAuth,
  async (req: Request, res: Response) => {
  try {
    const productId = getProductId(req.params.id);

    if (!productId) {
      res.status(400).json({
        success: false,
        message: "Invalid product ID.",
      });
      return;
    }

    const allowedFields = [
      "name",
      "sku",
      "category",
      "brand",
      "costPrice",
      "sellingPrice",
      "reorderLevel",
      "active",
      "packs",
    ];

    const updates: Record<string, unknown> = {};

    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(req.body ?? {}, field)) {
        updates[field] = req.body[field];
      }
    }

    const website = parseWebsiteFields(req.body);
    if (!website.ok) {
      res.status(400).json({ success: false, message: website.message });
      return;
    }

    if (Object.keys(updates).length === 0 && !hasWebsiteFields(req.body)) {
      res.status(400).json({
        success: false,
        message: "No supported product fields were provided.",
      });
      return;
    }

    // Validate fields before saving them.
    for (const field of ["name", "category", "brand"] as const) {
      if (field in updates) {
        if (typeof updates[field] !== "string") {
          res.status(400).json({
            success: false,
            message: `${field} must be text.`,
          });
          return;
        }

        updates[field] = (updates[field] as string).trim();

        if (field !== "brand" && !updates[field]) {
          res.status(400).json({
            success: false,
            message: `${field} cannot be empty.`,
          });
          return;
        }
      }
    }

    if ("packs" in updates) {
      const packsResult = parsePacks(updates.packs);
      if (!packsResult.ok) {
        res.status(400).json({ success: false, message: packsResult.message });
        return;
      }
      updates.packs = packsResult.packs;
    }

    if ("sku" in updates) {
      if (typeof updates.sku !== "string" || !updates.sku.trim()) {
        res.status(400).json({
          success: false,
          message: "SKU cannot be empty.",
        });
        return;
      }

      updates.sku = updates.sku.trim().toUpperCase();
    }

    for (const field of [
      "costPrice",
      "sellingPrice",
      "reorderLevel",
    ] as const) {
      if (field in updates && !isNonNegativeNumber(updates[field])) {
        res.status(400).json({
          success: false,
          message: `${field} must be a non-negative number.`,
        });
        return;
      }
    }

    if (
      "reorderLevel" in updates &&
      !Number.isInteger(updates.reorderLevel)
    ) {
      res.status(400).json({
        success: false,
        message: "Reorder level must be a whole number.",
      });
      return;
    }

    if ("active" in updates && typeof updates.active !== "boolean") {
      res.status(400).json({
        success: false,
        message: "Active must be true or false.",
      });
      return;
    }

    const db = await connectToDatabase();
    const products = db.collection<ProductDocument>("products");

    // Prevent changing a product's SKU to one already assigned elsewhere.
    if (updates.sku) {
      const duplicateSku = await findSkuConflict(db.collection("products"), String(updates.sku), productId);

      if (duplicateSku) {
        res.status(409).json({
          success: false,
          message: `SKU "${updates.sku}" is already used by ${duplicateSku.name || "another product"} (${duplicateSku.sku}).`,
        });
        return;
      }
    }

    const result = await products.findOneAndUpdate(
      { _id: productId },
      { $set: { ...updates, ...website.fields, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!result) {
      res.status(404).json({
        success: false,
        message: "Product not found.",
      });
      return;
    }

    res.json({
      success: true,
      message: "Product updated successfully.",
      product: serializeProduct(result),
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000
    ) {
      res.status(409).json({
        success: false,
        message: "That SKU already exists.",
      });
      return;
    }

    console.error("Could not update product:", error);

    res.status(500).json({
      success: false,
      message: "Could not update product.",
    });
  }
});

// ---------------------------------------------------------
// 6. STOCK ADJUSTMENTS AND HISTORY
// ---------------------------------------------------------

// GET /api/products/:id/adjustments
// Returns a product's stock movement history, newest first.
app.get(
  "/api/products/:id/adjustments",
  async (req: Request, res: Response) => {
    try {
      const productId = getProductId(req.params.id);

      if (!productId) {
        res.status(400).json({
          success: false,
          message: "Invalid product ID.",
        });
        return;
      }

      const db = await connectToDatabase();

      const adjustments = await db
        .collection<AdjustmentDocument>("stock_adjustments")
        .find({ productId })
        .sort({ createdAt: -1 })
        .toArray();

      res.json({
        success: true,
        adjustments: adjustments.map((adjustment) => ({
          ...adjustment,
          id: String(adjustment._id),
          productId: String(adjustment.productId),
        })),
      });
    } catch (error) {
      console.error("Could not fetch stock history:", error);

      res.status(500).json({
        success: false,
        message: "Could not fetch stock history.",
      });
    }
  }
);

// POST /api/products/:id/adjustments
//
// For Stock received: quantity is added.
// For Stock issued, Damaged stock and Lost stock: quantity is subtracted.
// For Stock correction: quantity is the NEW total stock, including zero.
//
// Each successful adjustment creates an audit record.
app.post("/api/products/:id/adjustments",
  async (req: Request, res: Response) => {
    try {
      const productId = getProductId(req.params.id);

      if (!productId) {
        res.status(400).json({
          success: false,
          message: "Invalid product ID.",
        });
        return;
      }

      const type = req.body?.type as AdjustmentType;
      const quantity = req.body?.quantity;
      const reason = cleanString(req.body?.reason);
      const reference = cleanString(req.body?.reference);

      if (!adjustmentTypes.includes(type)) {
        res.status(400).json({
          success: false,
          message: "Invalid stock adjustment type.",
        });
        return;
      }

      // Corrections may set stock to zero; other adjustment quantities
      // must be positive whole numbers.
      const validQuantity =
        type === "Stock correction"
          ? isNonNegativeNumber(quantity) && Number.isInteger(quantity)
          : isPositiveInteger(quantity);

      if (!validQuantity) {
        res.status(400).json({
          success: false,
          message:
            type === "Stock correction"
              ? "Corrected stock must be a non-negative whole number."
              : "Adjustment quantity must be a positive whole number.",
        });
        return;
      }

      if (!reason) {
        res.status(400).json({
          success: false,
          message: "Provide a reason for the stock adjustment.",
        });
        return;
      }

      const db = await connectToDatabase();
      const products = db.collection<ProductDocument>("products");

      const product = await products.findOne({
        _id: productId,
        active: { $ne: false },
      });

      if (!product) {
        res.status(404).json({
          success: false,
          message: "Active product not found.",
        });
        return;
      }

      const previousQuantity = product.quantity;
      let newQuantity: number;
      let change: number;

      if (type === "Stock correction") {
        newQuantity = quantity as number;
        change = newQuantity - previousQuantity;
      } else if (type === "Stock received") {
        change = quantity as number;
        newQuantity = previousQuantity + change;
      } else {
        change = -(quantity as number);
        newQuantity = previousQuantity + change;

        if (newQuantity < 0) {
          res.status(400).json({
            success: false,
            message: `Insufficient stock. Available quantity: ${previousQuantity}.`,
          });
          return;
        }
      }

      // Compare-and-set: update only if the stock still equals the
      // quantity we just read. This prevents silently overwriting a
      // concurrent stock change.
      const updatedProduct = await products.findOneAndUpdate(
        { _id: productId, quantity: previousQuantity },
        {
          $set: {
            quantity: newQuantity,
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );

      if (!updatedProduct) {
        res.status(409).json({
          success: false,
          message:
            "Stock changed during this adjustment. Refresh and try again.",
        });
        return;
      }

      const adjustment: AdjustmentDocument = {
        productId,
        productName: product.name,
        sku: product.sku,
        type,
        // For corrections, this is the corrected final quantity.
        // previousQuantity, newQuantity and change explain the movement.
        quantity: quantity as number,
        previousQuantity,
        newQuantity,
        change,
        reason,
        reference,
        createdAt: new Date(),
      };

      // Save the audit entry after the stock update.
      await db
        .collection<AdjustmentDocument>("stock_adjustments")
        .insertOne(adjustment);

      res.status(201).json({
        success: true,
        message: "Stock adjustment recorded successfully.",
        product: serializeProduct(updatedProduct),
        adjustment: {
          ...adjustment,
          productId: String(productId),
        },
      });
    } catch (error) {
      console.error("Stock adjustment failed:", error);

      res.status(500).json({
        success: false,
        message: "Could not record stock adjustment.",
      });
    }
  }
);

/* ---------------------------------------------------------
   CUSTOMER DATABASE
   --------------------------------------------------------- */

type CustomerType = "Customer" | "Company account";

type CustomerDocument = {
  name: string;
  phone: string;
  email: string;
  address: string;
  customerType: CustomerType;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
};

function serializeCustomer(customer: Document) {
  return {
    ...customer,
    id: String(customer._id),
    _id: String(customer._id),
  };
}

// Require authentication for all customer operations.
app.use("/api/customers", requireAuth);


// GET /api/customers?search=...
app.get("/api/customers", async (req: Request, res: Response) => {
  try {
    const db = await connectToDatabase();
    const collection = db.collection<CustomerDocument>("customers");
    const search = cleanString(req.query.search).slice(0, 100);
    const requestedLimit = Number(req.query.limit ?? 200);
    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 1000)
      : 200;

    const filter: Record<string, unknown> = {};

    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const expression = new RegExp(escaped, "i");

      filter.$or = [
        { name: expression },
        { phone: expression },
        { email: expression },
        { address: expression },
      ];
    }

    const customers = await collection
      .find(filter)
      .sort({ name: 1 })
      .limit(limit)
      .toArray();

    res.json({
      success: true,
      customers: customers.map((customer) =>
        serializeCustomer(customer as unknown as Document)
      ),
      count: customers.length,
    });
  } catch (error) {
    console.error("Could not fetch customers:", error);
    res.status(500).json({
      success: false,
      message: "Could not fetch customers.",
    });
  }
});

// GET /api/customers/:id
app.get("/api/customers/:id", async (req: Request, res: Response) => {
  try {
    const customerId = getProductId(req.params.id);

    if (!customerId) {
      res.status(400).json({
        success: false,
        message: "Invalid customer ID.",
      });
      return;
    }

    const db = await connectToDatabase();
    const customer = await db
      .collection<CustomerDocument>("customers")
      .findOne({ _id: customerId });

    if (!customer) {
      res.status(404).json({
        success: false,
        message: "Customer not found.",
      });
      return;
    }

    res.json({
      success: true,
      customer: serializeCustomer(customer as unknown as Document),
    });
  } catch (error) {
    console.error("Could not fetch customer:", error);
    res.status(500).json({
      success: false,
      message: "Could not fetch customer.",
    });
  }
});

// POST /api/customers
app.post("/api/customers", async (req: Request, res: Response) => {
  try {
    const name = cleanString(req.body?.name ?? req.body?.customerName);
    const phone = cleanString(req.body?.phone ?? req.body?.customerPhone);
    const email = cleanString(req.body?.email ?? req.body?.customerEmail).toLowerCase();
    const address = cleanString(req.body?.address ?? req.body?.customerAddress);
    const requestedType = cleanString(req.body?.customerType);
    const notes = cleanString(req.body?.notes);

    const customerType: CustomerType =
      requestedType === "Company account" ? "Company account" : "Customer";

    if (!name) {
      res.status(400).json({
        success: false,
        message: "Customer name is required.",
      });
      return;
    }

    if (name.length > 150 || phone.length > 40 ||
        email.length > 254 || address.length > 300 ||
        notes.length > 2000) {
      res.status(400).json({
        success: false,
        message: "One or more customer fields exceed the allowed length.",
      });
      return;
    }

    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({
        success: false,
        message: "Enter a valid email address.",
      });
      return;
    }

    const db = await connectToDatabase();
    const customers = db.collection<CustomerDocument>("customers");

    // Avoid registering the same customer twice when a phone or email
    // has already been supplied. Names alone are not unique.
    if (phone || email) {
      const duplicateConditions: Record<string, string>[] = [];

      if (phone) duplicateConditions.push({ phone });
      if (email) duplicateConditions.push({ email });

      const existing = await customers.findOne({
        $or: duplicateConditions,
      });

      if (existing) {
        res.status(409).json({
          success: false,
          message: "A customer with that phone number or email already exists.",
          customer: serializeCustomer(existing as unknown as Document),
        });
        return;
      }
    }

    const now = new Date();

    const newCustomer: CustomerDocument = {
      name,
      phone,
      email,
      address,
      customerType,
      notes,
      createdAt: now,
      updatedAt: now,
    };

    const result = await customers.insertOne(newCustomer);

    res.status(201).json({
      success: true,
      message: "Customer registered successfully.",
      customer: serializeCustomer({
        _id: result.insertedId,
        ...newCustomer,
      } as unknown as Document),
    });
  } catch (error) {
    console.error("Could not register customer:", error);
    res.status(500).json({
      success: false,
      message: "Could not register customer.",
    });
  }
});

// PUT /api/customers/:id
app.put("/api/customers/:id", async (req: Request, res: Response) => {
  try {
    const customerId = getProductId(req.params.id);

    if (!customerId) {
      res.status(400).json({
        success: false,
        message: "Invalid customer ID.",
      });
      return;
    }

    const allowedFields = [
      "name",
      "phone",
      "email",
      "address",
      "customerType",
      "notes",
    ] as const;

    const updates: Record<string, string> = {};

    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(req.body ?? {}, field)) {
        if (typeof req.body[field] !== "string") {
          res.status(400).json({
            success: false,
            message: `${field} must be text.`,
          });
          return;
        }

        updates[field] = req.body[field].trim();
      }
    }

    if (Object.keys(updates).length === 0) {
      res.status(400).json({
        success: false,
        message: "Provide at least one customer field to update.",
      });
      return;
    }

    if ("name" in updates && !updates.name) {
      res.status(400).json({
        success: false,
        message: "Customer name cannot be empty.",
      });
      return;
    }

    if (
      "customerType" in updates &&
      !["Customer", "Company account"].includes(updates.customerType)
    ) {
      res.status(400).json({
        success: false,
        message: "Invalid customer type.",
      });
      return;
    }

    if (
      "email" in updates &&
      updates.email &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email)
    ) {
      res.status(400).json({
        success: false,
        message: "Enter a valid email address.",
      });
      return;
    }

    if ("email" in updates) {
      updates.email = updates.email.toLowerCase();
    }

    if (
      ("phone" in updates && updates.phone) ||
      ("email" in updates && updates.email)
    ) {
      const duplicateConditions: Record<string, string>[] = [];

      if (updates.phone) duplicateConditions.push({ phone: updates.phone });
      if (updates.email) duplicateConditions.push({ email: updates.email });

      if (duplicateConditions.length) {
        const duplicate = await (await connectToDatabase())
          .collection<CustomerDocument>("customers")
          .findOne({
            _id: { $ne: customerId },
            $or: duplicateConditions,
          });

        if (duplicate) {
          res.status(409).json({
            success: false,
            message: "Another customer already uses that phone number or email.",
          });
          return;
        }
      }
    }

    const db = await connectToDatabase();

    const updated = await db
      .collection<CustomerDocument>("customers")
      .findOneAndUpdate(
        { _id: customerId },
        { $set: { ...updates, updatedAt: new Date() } },
        { returnDocument: "after" }
      );

    if (!updated) {
      res.status(404).json({
        success: false,
        message: "Customer not found.",
      });
      return;
    }

    res.json({
      success: true,
      message: "Customer updated successfully.",
      customer: serializeCustomer(updated as unknown as Document),
    });
  } catch (error) {
    console.error("Could not update customer:", error);
    res.status(500).json({
      success: false,
      message: "Could not update customer.",
    });
  }
});

// ---------------------------------------------------------
// 7. POINT OF SALE / SALES HISTORY
// ---------------------------------------------------------

type SaleItemInput = {
  type?: "product" | "custom";
  productId?: string;
  name?: string;
  customType?: "Service" | "Labour" | "Material" | "Other";
  unitPrice?: number;
  quantity: number;
  discount?: number; // Per-line discount percentage from 0 to 100.
  pack?: string; // Sell as a pack, e.g. "Pair"; absent = single units.
};

type SaleLine = {
  type: "product" | "custom";
  productId?: ObjectId;
  customType?: "Service" | "Labour" | "Material" | "Other";
  name: string;
  sku?: string;
  category?: string;
  brand?: string;
  unitPrice: number;
  // Cost price at the time of sale, for profit reports (product lines only).
  unitCost?: number;
  // Catalogue price at the time of sale (differs from unitPrice when bargained).
  listPrice?: number;
  quantity: number;
  // Sold as a pack: its name, the single units in one pack, and the single units taken from stock.
  pack?: string;
  packSize?: number;
  stockQuantity?: number;
  discountPercent: number;
  discountAmount: number;
  lineTotal: number;
};


// ---------------------------------------------------------
// DASHBOARD SUMMARY
// ---------------------------------------------------------

// Require authentication for dashboard data.
app.use("/api/dashboard", requireAuth);

// GET /api/dashboard?period=7|30|90
// Uses saved MongoDB records; it does not rely on the paginated sales endpoint.
app.get("/api/dashboard", async (req: Request, res: Response) => {
  try {
    const db = await connectToDatabase();
    const requestedPeriod = Number(req.query.period ?? 7);
    const periodDays = [7, 30, 90].includes(requestedPeriod) ? requestedPeriod : 7;
    const now = new Date();

    // The business operates in Uganda (Africa/Kampala, UTC+3).
    const kampalaDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Kampala",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const [year, month, day] = kampalaDate.split("-").map(Number);
    const todayStart = new Date(Date.UTC(year, month - 1, day) - 3 * 60 * 60 * 1000);
    const rangeStart = new Date(todayStart.getTime() - (periodDays - 1) * 24 * 60 * 60 * 1000);

    const productsCollection = db.collection<ProductDocument>("products");
    const salesCollection = db.collection("sales");
    const activeProducts = await productsCollection
      .find({ active: { $ne: false } })
      .project({ name: 1, sku: 1, quantity: 1, reorderLevel: 1, category: 1 })
      .toArray();

    const [periodSales, outstandingSales] = await Promise.all([
      salesCollection.find({ createdAt: { $gte: rangeStart, $lte: now } })
        .sort({ createdAt: -1 })
        .toArray(),
      salesCollection.find({ balance: { $gt: 0 } })
        .project({ balance: 1, customerName: 1, customer: 1 })
        .toArray(),
    ]);

    const dateKey = (value: Date | string) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Kampala",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(value));

    const todayKey = dateKey(now);
    const todaySales = periodSales.filter((sale) => sale.createdAt && dateKey(sale.createdAt) === todayKey);
    const revenueToday = todaySales.reduce((sum, sale) => sum + Number(sale.grandTotal || 0), 0);
    const lowStockProducts = activeProducts
      .filter((product) => Number(product.quantity || 0) <= Number(product.reorderLevel ?? 5))
      .sort((a, b) => Number(a.quantity || 0) - Number(b.quantity || 0))
      .slice(0, 8)
      .map((product) => ({
        name: product.name,
        sku: product.sku,
        stock: Number(product.quantity || 0),
        reorderLevel: Number(product.reorderLevel ?? 5),
      }));

    const chartByDate = new Map<string, number>();
    for (let offset = 0; offset < periodDays; offset += 1) {
      const date = new Date(rangeStart.getTime() + offset * 24 * 60 * 60 * 1000);
      chartByDate.set(dateKey(date), 0);
    }
    for (const sale of periodSales) {
      if (!sale.createdAt) continue;
      const key = dateKey(sale.createdAt);
      if (chartByDate.has(key)) {
        chartByDate.set(key, (chartByDate.get(key) || 0) + Number(sale.grandTotal || 0));
      }
    }

    const revenueChart = Array.from(chartByDate.entries()).map(([date, amount]) => ({
      date,
      label: new Intl.DateTimeFormat("en-UG", {
        timeZone: "Africa/Kampala",
        day: "numeric",
        month: periodDays === 7 ? "short" : undefined,
      }).format(new Date(`${date}T12:00:00+03:00`)),
      amount,
    }));

    const bestSellers = new Map<string, { name: string; quantity: number; revenue: number }>();
    for (const sale of periodSales) {
      for (const item of Array.isArray(sale.items) ? sale.items : []) {
        const key = String(item.productId || item.sku || item.name || "unknown");
        const existing = bestSellers.get(key) || {
          name: String(item.name || "Unknown product"),
          quantity: 0,
          revenue: 0,
        };
        existing.quantity += Number(item.stockQuantity ?? item.quantity ?? 0); // single units (a Pair counts as 2)
        existing.revenue += Number(item.lineTotal ?? (Number(item.unitPrice || 0) * Number(item.quantity || 0)));
        bestSellers.set(key, existing);
      }
    }

    res.json({
      success: true,
      generatedAt: now.toISOString(),
      periodDays,
      stats: {
        revenueToday,
        transactionsToday: todaySales.length,
        averageSaleToday: todaySales.length ? Math.round(revenueToday / todaySales.length) : 0,
        activeProducts: activeProducts.length,
        categoryCount: new Set(activeProducts.map((product) => product.category).filter(Boolean)).size,
        lowStockCount: activeProducts.filter((product) => Number(product.quantity || 0) <= Number(product.reorderLevel ?? 5)).length,
        outOfStockCount: activeProducts.filter((product) => Number(product.quantity || 0) <= 0).length,
        outstandingBalance: outstandingSales.reduce((sum, sale) => sum + Number(sale.balance || 0), 0),
        customersWithBalances: new Set(outstandingSales.map((sale) => String(sale.customerId || sale.customerName || sale.customer || "Walk-in customer"))).size,
      },
      revenueChart,
      lowStockProducts,
      recentSales: periodSales.slice(0, 8).map((sale) => ({
        id: String(sale._id),
        ref: String(sale.receiptNumber || sale._id),
        createdAt: sale.createdAt,
        customer: String(sale.customerName || sale.customer || "Walk-in customer"),
        total: Number(sale.grandTotal || 0),
        status: String(sale.paymentStatus || (Number(sale.balance || 0) > 0 ? (Number(sale.amountPaid || 0) > 0 ? "partial" : "unpaid") : "paid")),
      })),
      bestSellingProducts: Array.from(bestSellers.values())
        .sort((a, b) => b.quantity - a.quantity)
        .slice(0, 5),
    });
  } catch (error) {
    console.error("Could not load dashboard data:", error);
    res.status(500).json({ success: false, message: "Could not load dashboard data." });
  }
});

// Require authentication for all sales operations.
app.use("/api/sales", requireAuth);

// GET /api/sales
// Returns recent saved sales for the Sales History page.
app.get("/api/sales", async (req: Request, res: Response) => {
  try {
    const db = await connectToDatabase();
    const requestedLimit = Number(req.query.limit ?? 50);
    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 200)
      : 50;

    const sales = await db
      .collection("sales")
      .find({})
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    res.json({
      success: true,
      sales: sales.map((sale) => ({
        ...sale,
        id: String(sale._id),
        _id: String(sale._id),
      })),
      count: sales.length,
    });
  } catch (error) {
    console.error("Could not fetch sales:", error);
    res.status(500).json({ success: false, message: "Could not fetch sales history." });
  }
});

// GET /api/sales/:id
// Returns a single saved sale, suitable for displaying or printing a receipt.
app.get("/api/sales/:id", async (req: Request, res: Response) => {
  try {
    const saleId = getProductId(req.params.id);
    if (!saleId) {
      res.status(400).json({ success: false, message: "Invalid sale ID." });
      return;
    }

    const db = await connectToDatabase();
    const sale = await db.collection("sales").findOne({ _id: saleId });
    if (!sale) {
      res.status(404).json({ success: false, message: "Sale not found." });
      return;
    }

    res.json({ success: true, sale: { ...sale, id: String(sale._id), _id: String(sale._id) } });
  } catch (error) {
    console.error("Could not fetch sale:", error);
    res.status(500).json({ success: false, message: "Could not fetch sale." });
  }
});

// POST /api/sales
// Finalizes a checkout. Product prices and stock always come from MongoDB,
// never from the browser. Stock deduction, audit records, and sale insertion
// run in one transaction so a failed checkout cannot leave partial changes.
app.post("/api/sales", async (req: Request, res: Response) => {
  const session = client.startSession();

  try {
    const clientSaleId = typeof req.body?.clientSaleId === "string" ? req.body.clientSaleId.trim() : "";
    if (clientSaleId.length > 120) {
      res.status(400).json({ success: false, message: "Invalid sale request ID." });
      return;
    }
    const items = req.body?.items as SaleItemInput[] | undefined;
    // Customer details submitted by the POS checkout.
const customer = cleanString(req.body?.customerName ?? req.body?.customer)
  || "Walk-in customer";

const customerName = customer;
const customerPhone = cleanString(req.body?.customerPhone);
const customerEmail = cleanString(req.body?.customerEmail);
const customerAddress = cleanString(req.body?.customerAddress);
const customerType =
  cleanString(req.body?.customerType) === "Company account"
    ? "Company account"
    : "Customer";

    // Optional link to a registered customer.
// Walk-in sales remain supported.
const customerIdInput = cleanString(req.body?.customerId);
let customerId: ObjectId | null = null;

if (customerIdInput) {
  if (!ObjectId.isValid(customerIdInput)) {
    res.status(400).json({
      success: false,
      message: "Invalid customer ID.",
    });
    return;
  }

  customerId = new ObjectId(customerIdInput);
}

const paymentMethod = cleanString(req.body?.paymentMethod);
    const amountPaidInput = req.body?.amountPaid;
    const overallDiscountInput = req.body?.overallDiscount ?? 0;
    const taxEnabled = req.body?.taxEnabled === true;
    const allowedPaymentMethods = ["Cash", "Mobile Money", "Bank transfer", "Card"];

    if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
      res.status(400).json({ success: false, message: "Add between 1 and 200 items to the sale." });
      return;
    }
    if (!allowedPaymentMethods.includes(paymentMethod)) {
      res.status(400).json({ success: false, message: "Select a valid payment method." });
      return;
    }
    if (!isNonNegativeNumber(amountPaidInput) || amountPaidInput > Number.MAX_SAFE_INTEGER) {
      res.status(400).json({ success: false, message: "Amount paid must be a non-negative number." });
      return;
    }
    if (!isNonNegativeNumber(overallDiscountInput) || overallDiscountInput > Number.MAX_SAFE_INTEGER) {
      res.status(400).json({ success: false, message: "Overall discount must be a non-negative amount." });
      return;
    }

    // Validate each line and aggregate registered products for atomic stock checks.
    // Keyed by product and pack, so a Single line and a Pair line can carry different prices.
    const combined = new Map<string, { productId: string; pack: string; quantity: number; discount: number; unitPrice?: number }>();
    const customItemTypes = ["Service", "Labour", "Material", "Other"] as const;
    for (const item of items) {
      if (!item || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
        res.status(400).json({ success: false, message: "Each sale quantity must be a positive whole number." });
        return;
      }
      const discount = item.discount ?? 0;
      if (typeof discount !== "number" || !Number.isFinite(discount) || discount < 0 || discount > 100) {
        res.status(400).json({ success: false, message: "Line discounts must be between 0 and 100 percent." });
        return;
      }

      if (item.type === "custom") {
        if (typeof item.name !== "string" || !item.name.trim() || item.name.trim().length > 200) {
          res.status(400).json({ success: false, message: "Custom item descriptions must be between 1 and 200 characters." });
          return;
        }
        if (!isNonNegativeNumber(item.unitPrice)) {
          res.status(400).json({ success: false, message: "Custom item prices must be non-negative numbers." });
          return;
        }
        if (item.unitPrice > Number.MAX_SAFE_INTEGER || !Number.isFinite(item.unitPrice * item.quantity) || item.unitPrice * item.quantity > Number.MAX_SAFE_INTEGER) {
          res.status(400).json({ success: false, message: "Custom item line totals exceed the supported amount." });
          return;
        }
        if (item.customType !== undefined && !customItemTypes.includes(item.customType)) {
          res.status(400).json({ success: false, message: "Select a valid custom item type." });
          return;
        }
        continue;
      }

      if (item.type !== undefined && item.type !== "product") {
        res.status(400).json({ success: false, message: "Select a valid sale line type." });
        return;
      }
      // Optional agreed (bargained) price for a product line.
      if (item.unitPrice !== undefined && (!isNonNegativeNumber(item.unitPrice) || item.unitPrice > Number.MAX_SAFE_INTEGER)) {
        res.status(400).json({ success: false, message: "Product prices must be non-negative numbers." });
        return;
      }
      if (typeof item.productId !== "string" || !getProductId(item.productId)) {
        res.status(400).json({ success: false, message: "A sale contains an invalid product ID." });
        return;
      }
      if (item.pack !== undefined && (typeof item.pack !== "string" || !item.pack.trim() || item.pack.trim().length > 30)) {
        res.status(400).json({ success: false, message: "A sale line has an invalid pack." });
        return;
      }
      const pack = typeof item.pack === "string" ? item.pack.trim() : "";
      const combinedKey = `${item.productId}|${pack.toLowerCase()}`;

      const previous = combined.get(combinedKey);
      if (previous && previous.unitPrice !== item.unitPrice) {
        res.status(400).json({ success: false, message: "The same product cannot have different prices on separate lines." });
        return;
      }
      if (previous && previous.discount !== discount) {
        res.status(400).json({ success: false, message: "The same product cannot have different discounts on separate lines." });
        return;
      }
      const combinedQuantity = (previous?.quantity ?? 0) + item.quantity;
      if (!Number.isSafeInteger(combinedQuantity)) {
        res.status(400).json({ success: false, message: "Combined product quantity exceeds the supported amount." });
        return;
      }
      combined.set(combinedKey, {
        productId: item.productId,
        pack,
        quantity: combinedQuantity,
        discount,
        unitPrice: item.unitPrice,
      });
    }

    const db = await connectToDatabase();
    // Ensure the selected customer exists before processing the sale.
if (customerId) {
  const registeredCustomer = await db
    .collection<CustomerDocument>("customers")
    .findOne({ _id: customerId });

  if (!registeredCustomer) {
    res.status(400).json({
      success: false,
      message: "Selected customer does not exist. Refresh the customer list.",
    });
    return;
  }
}

    const products = db.collection<ProductDocument>("products");
    const adjustments = db.collection<AdjustmentDocument>("stock_adjustments");
    const sales = db.collection("sales");

    // Return the original result when a checkout is retried with the same ID.
    if (clientSaleId) {
      const existing = await sales.findOne({ clientSaleId });
      if (existing) {
        res.status(200).json({
          success: true,
          message: "Sale was already completed.",
          sale: { ...existing, id: String(existing._id), _id: String(existing._id) },
        });
        return;
      }
    }

    const now = new Date();
    const receiptNumber = `MS-${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

    let savedSale: Document | null = null;

    await session.withTransaction(async () => {
      const saleLines: SaleLine[] = [];
      const productsById = new Map<string, Document>();

      // Read every registered product inside the transaction. Custom lines never
      // look up inventory and are never considered for stock deduction.
      // Stock is counted in single units: a Pair line needs 2 per pair sold.
      const singlesNeeded = new Map<string, number>();
      for (const requested of combined.values()) {
        const id = requested.productId;
        let product = productsById.get(id);
        if (!product) {
          const found = await products.findOne(
            { _id: new ObjectId(id), active: { $ne: false } },
            { session }
          );
          if (!found) {
            throw new Error(`PRODUCT_NOT_FOUND:${id}`);
          }
          product = found;
          productsById.set(id, product);
        }
        let size = 1;
        if (requested.pack) {
          const pack = findPack(product, requested.pack);
          if (!pack) throw new Error(`PACK_NOT_FOUND:${product.name}:${requested.pack}`);
          size = pack.size;
        }
        singlesNeeded.set(id, (singlesNeeded.get(id) ?? 0) + requested.quantity * size);
      }
      for (const [id, needed] of singlesNeeded.entries()) {
        const product = productsById.get(id)!;
        if (product.quantity < needed) {
          throw new Error(`INSUFFICIENT_STOCK:${product.name}:${product.quantity}`);
        }
      }

      // Build saved lines in the same order as the cashier entered them.
      for (const item of items) {
        const discountPercent = item.discount ?? 0;
        if (item.type === "custom") {
          const unitPrice = item.unitPrice!;
          const grossLine = unitPrice * item.quantity;
          const discountAmount = Math.round((grossLine * discountPercent) / 100);
          saleLines.push({
            type: "custom",
            customType: item.customType ?? "Other",
            name: item.name!.trim(),
            unitPrice,
            quantity: item.quantity,
            discountPercent,
            discountAmount,
            lineTotal: grossLine - discountAmount,
          });
          continue;
        }

        const product = productsById.get(item.productId!)!;
        const pack = typeof item.pack === "string" && item.pack.trim() ? findPack(product, item.pack) : null;
        const packSize = pack ? pack.size : 1;
        // A pack has its own price; its cost is the single cost times the pack size.
        const listPrice = pack ? Number(pack.price) : Number(product.sellingPrice);
        const costPrice = Number(product.costPrice || 0) * packSize;
        const lineName = pack ? `${String(product.name ?? "")} (${pack.name})` : String(product.name ?? "");
        // The cashier may agree a different price (bargain or premium),
        // but never below the product's cost price.
        const unitPrice = item.unitPrice !== undefined ? item.unitPrice : listPrice;
        if (item.unitPrice !== undefined && unitPrice < costPrice) {
          throw new Error(`BELOW_COST:${lineName}:${costPrice}`);
        }
        // Products imported without a price must be priced before they are sold.
        if (unitPrice <= 0) {
          throw new Error(`NO_PRICE:${lineName}`);
        }
        if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > Number.MAX_SAFE_INTEGER) {
          throw new Error(`INVALID_PRICE:${product.name}`);
        }
        const grossLine = unitPrice * item.quantity;
        if (!Number.isFinite(grossLine) || grossLine > Number.MAX_SAFE_INTEGER) {
          throw new Error(`INVALID_PRICE:${product.name}`);
        }
        const discountAmount = Math.round((grossLine * discountPercent) / 100);
        saleLines.push({
          type: "product",
          productId: new ObjectId(item.productId!),
          name: lineName,
          sku: String(product.sku ?? ""),
          category: String(product.category ?? ""),
          brand: String(product.brand ?? ""),
          unitPrice,
          unitCost: Number.isFinite(costPrice) ? costPrice : 0,
          listPrice,
          quantity: item.quantity,
          ...(pack ? { pack: pack.name, packSize, stockQuantity: item.quantity * packSize } : {}),
          discountPercent,
          discountAmount,
          lineTotal: grossLine - discountAmount,
        });
      }

      const subtotal = saleLines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
      if (!Number.isFinite(subtotal) || subtotal > Number.MAX_SAFE_INTEGER) {
        throw new Error("SALE_TOTAL_OUT_OF_RANGE");
      }
      const lineDiscountTotal = saleLines.reduce((sum, line) => sum + line.discountAmount, 0);
      const beforeOverallDiscount = Math.max(0, subtotal - lineDiscountTotal);
      const overallDiscount = Math.min(overallDiscountInput, beforeOverallDiscount);
      const taxableAmount = Math.max(
  0,
  beforeOverallDiscount - overallDiscount,
);

// Read the authoritative tax configuration saved in business settings.
const savedSettings = await db
  .collection<BusinessSettingsDocument>("settings")
  .findOne({ _id: "business" }, { session });

const configuredTaxEnabled =
  savedSettings?.taxEnabled === true;

const configuredTaxLabel =
  typeof savedSettings?.taxLabel === "string" &&
  savedSettings.taxLabel.trim()
    ? savedSettings.taxLabel.trim()
    : "Tax";

const configuredTaxRate = Number(savedSettings?.taxRate ?? 0);

if (
  !Number.isFinite(configuredTaxRate) ||
  configuredTaxRate < 0 ||
  configuredTaxRate > 100
) {
  throw new Error("INVALID_TAX_CONFIGURATION");
}

const taxEnabled = configuredTaxEnabled;
const taxLabel = configuredTaxLabel;
const taxRate = taxEnabled ? configuredTaxRate : 0;

const tax = Math.round((taxableAmount * taxRate) / 100);
const grandTotal = taxableAmount + tax;
      const amountPaid = Math.min(amountPaidInput, grandTotal);
      const balance = Math.max(0, grandTotal - amountPaid);
      const change = Math.max(0, amountPaidInput - grandTotal);
      const paymentStatus = balance === 0 ? "paid" : amountPaid > 0 ? "partial" : "unpaid";

      // Use conditional stock updates as an extra guard against overselling.
      for (const line of saleLines) {
        if (line.type !== "product" || !line.productId) continue;
        const singles = line.stockQuantity ?? line.quantity;
        const previous = await products.findOne(
          { _id: line.productId },
          { session, projection: { quantity: 1 } }
        );
        if (!previous || previous.quantity < singles) {
          throw new Error(`INSUFFICIENT_STOCK:${line.name}:${previous?.quantity ?? 0}`);
        }

        const update = await products.updateOne(
          { _id: line.productId, quantity: { $gte: singles }, active: { $ne: false } },
          { $inc: { quantity: -singles }, $set: { updatedAt: now } },
          { session }
        );
        if (update.modifiedCount !== 1) {
          throw new Error(`INSUFFICIENT_STOCK:${line.name}:0`);
        }

        // Sales are also written to stock history so inventory audits show the deduction.
        await adjustments.insertOne({
          productId: line.productId,
          productName: line.name,
          sku: line.sku ?? "",
          type: "Stock issued",
          quantity: singles,
          previousQuantity: previous.quantity,
          newQuantity: previous.quantity - singles,
          change: -singles,
          reason: "Customer sale",
          reference: receiptNumber,
          createdAt: now,
        }, { session });
      }

      const saleDocument = {
  ...(clientSaleId ? { clientSaleId } : {}),
  receiptNumber,

  // Business details as they are today, so a later rename never changes this receipt.
  businessSnapshot: snapshotFromSettings(savedSettings),

  // Preserve the existing customer field for compatibility with other pages.
  customer,
customerId: customerId ? String(customerId) : null,
customerName,
customerPhone,
customerEmail,
customerAddress,
customerType,

      items: saleLines.map((line) => ({
        ...line,
        ...(line.productId ? { productId: String(line.productId) } : {}),
      })),
        subtotal,
        lineDiscountTotal,
        overallDiscount,
        taxEnabled,
        taxLabel,
        taxRate,
        tax,
        grandTotal,
        paymentMethod,
        amountPaid,
        balance,
        change,
        paymentStatus,
        createdAt: now,
        updatedAt: now,
      };

      const insertResult = await sales.insertOne(saleDocument, { session });
      savedSale = { _id: insertResult.insertedId, ...saleDocument };
    });

    res.status(201).json({
      success: true,
      message: "Sale completed and stock updated successfully.",
      sale: (() => {
  const finalSale = savedSale as unknown as Document | null;

  return finalSale
    ? {
        ...finalSale,
        id: String(finalSale._id),
        _id: String(finalSale._id),
      }
    : null;
})(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("POS sale failed:", message);

    if (message.startsWith("PRODUCT_NOT_FOUND:")) {
      res.status(404).json({ success: false, message: "One of the products is no longer available. Refresh the catalogue and try again." });
      return;
    }
    if (message.startsWith("INSUFFICIENT_STOCK:")) {
      const details = message.split(":");
      res.status(409).json({ success: false, message: `Insufficient stock for ${details[1]}. Available quantity: ${details[2] ?? "0"}. Refresh the catalogue and adjust the cart.` });
      return;
    }
    if (message.startsWith("PACK_NOT_FOUND:")) {
      const details = message.split(":");
      res.status(409).json({ success: false, message: `${details[1]} is no longer sold as a ${details[2]}. Refresh the catalogue and change the cart line.` });
      return;
    }
    if (message.startsWith("NO_PRICE:")) {
      res.status(400).json({ success: false, message: `${message.slice(9)} has no price yet. Enter the agreed price on the cart line, or set it in Products.` });
      return;
    }
    if (message.startsWith("BELOW_COST:")) {
      const details = message.split(":");
      res.status(400).json({ success: false, message: `${details[1]} cannot be sold below its cost price (UGX ${Number(details[2] || 0).toLocaleString("en-UG")}).` });
      return;
    }
    if (message.startsWith("INVALID_PRICE:")) {
      res.status(400).json({ success: false, message: "A product has an invalid selling price. Correct the product before selling it." });
      return;
    }

    // Transactions require a MongoDB replica set or sharded cluster (Atlas supports this).
    res.status(500).json({ success: false, message: "Could not complete the sale. No stock changes were committed." });
  } finally {
    await session.endSession();
  }
});

// ---------------------------------------------------------
// 7b. FEATURE ROUTES
// ---------------------------------------------------------

app.use(productImportRoutes); // POST /api/products/import
app.use(skuRoutes); // GET /api/sku-suggestions (last and next SKU for a category)
app.use(publicRoutes); // /api/public/* for the website (no login, safe fields only)
app.use(websiteOrderRoutes); // /api/public/orders (website) and /api/website-orders (staff)
app.use(productPhotoRoutes); // /api/products/:id/photo
app.use(productWebsiteRoutes); // /api/products/:id/gallery (extra website photos)
app.use(paymentRoutes); // /api/sales/:id/payments, /api/balances
app.use("/api/quotations", quotationRoutes);
app.use("/api/jobs", jobRoutes);
app.use("/api/serials", serialRoutes);
app.use("/api/activity", activityRoutes);
app.use("/api/backup", backupRoutes);
app.use("/api", supplierRoutes); // /api/suppliers, /api/stock-receipts
app.use("/api", expenseRoutes); // /api/expenses, /api/cashups, /api/reports/profit

// ---------------------------------------------------------
// 7c. THE APP ITSELF (built React files)
// ---------------------------------------------------------
// The server also serves the built app from client/dist, so the whole system
// runs as one Render service with one link. Any address that is not /api/...
// returns the app, which then shows the right page.
const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/dist");

if (existsSync(path.join(clientDist, "index.html"))) {
  app.use(
    express.static(clientDist, {
      index: false,
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          // Hashed build files never change.
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }),
  );
  app.get(/^\/(?!api\/).*/, (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(clientDist, "index.html"));
  });
} else {
  console.log("client/dist not found: serving the API only.");
}

// Unknown API addresses get a JSON 404 instead of the app.
app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ success: false, message: "API endpoint not found." });
});

// ---------------------------------------------------------
// 8. ERROR HANDLING
// ---------------------------------------------------------

// Handle invalid uploads and other errors passed through Express middleware.
app.use(
  (
    error: Error,
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    console.error("API middleware error:", error.message);

    // If a response has already started, let Express close it instead of
    // trying to send a second one (this caused ERR_HTTP_HEADERS_SENT).
    if (res.headersSent) {
      next(error);
      return;
    }

    // Broken or oversized JSON from a client is the client's mistake, not a server fault.
    const bodyError = (error as { type?: string }).type;
    if (bodyError === "entity.parse.failed") {
      res.status(400).json({ success: false, message: "The request could not be read." });
      return;
    }
    if (bodyError === "entity.too.large") {
      res.status(413).json({ success: false, message: "The request is too large." });
      return;
    }

    if (error instanceof multer.MulterError) {
      res.status(400).json({
        success: false,
        message:
          error.code === "LIMIT_FILE_SIZE"
            ? "The file is too large."
            : "Image upload error.",
      });
      return;
    }

    if (error.message.startsWith("CORS blocked origin:")) {
      res.status(403).json({
        success: false,
        message: "This frontend origin is not allowed.",
      });
      return;
    }

    res.status(500).json({
      success: false,
      message: "An unexpected server error occurred.",
    });
  }
);

// ---------------------------------------------------------
// 9. START SERVER
// ---------------------------------------------------------

async function startServer() {
  try {
    const db = await connectToDatabase();
    await db.collection("sales").createIndex({ clientSaleId: 1 }, { unique: true, sparse: true });
    await Promise.all([
      db.collection("quotations").createIndex({ number: 1 }, { unique: true }),
      db.collection("quotations").createIndex({ createdAt: -1 }),
      db.collection("jobs").createIndex({ number: 1 }, { unique: true }),
      db.collection("serials").createIndex({ serialNumber: 1 }, { unique: true }),
      db.collection("stock_receipts").createIndex({ number: 1 }, { unique: true }),
      db.collection("expenses").createIndex({ date: -1 }),
      db.collection("cashups").createIndex({ date: 1 }, { unique: true }),
      db.collection("activity_log").createIndex({ createdAt: -1 }),
      db.collection("website_orders").createIndex({ number: 1 }, { unique: true }),
      db.collection("website_orders").createIndex({ status: 1, createdAt: -1 }),
      db.collection("sales").createIndex({ "payments.receivedAt": 1 }),
    ]);

    configureAuthDatabase(db);
  configureUserRoutesDatabase(db);

    // One-off tidy-up (safe to run every start): fire extinguishers and batons were
    // first entered under Metal Detectors; they belong in Safety & Guard Equipment.
    const moved = await db.collection("products").updateMany(
      { category: "Metal Detectors", subcategory: { $in: ["Fire extinguishers", "Guard equipment"] } },
      { $set: { category: "Safety & Guard Equipment", updatedAt: new Date() } },
    );
    if (moved.modifiedCount > 0) console.log(`Moved ${moved.modifiedCount} product(s) to Safety & Guard Equipment.`);

    // One-time rename to MS Security Systems Ltd; old documents keep the old name.
    await runRenameMigration(db).catch((error) => console.error("Rename update failed; will retry on next start", error));

    app.listen(port, () => {
      console.log(`MS Security Systems API running on http://localhost:${port}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exitCode = 1;
  }
}

void startServer();
