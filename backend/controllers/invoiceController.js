import crypto from "node:crypto";
import path from "path";
import prisma from "../config/db.js";

const API_BASE = "http://localhost:4000";
const VALID_STATUSES = new Set(["draft", "unpaid", "paid", "overdue"]);

function serializeInvoice(inv) {
  if (!inv) return null;
  return {
    ...inv,
    _id: inv.id,
  };
}

function getActorScope(req) {
  if (req.actor?.type === "user" && req.actor.id) {
    const userId = String(req.actor.id);
    return {
      type: "user",
      id: userId,
      where: { owner: userId },
      createOwnerFields: { owner: userId, guestSessionId: null },
      owns: (inv) => Boolean(inv.owner && String(inv.owner) === userId),
    };
  }
  if (req.actor?.type === "guest" && req.actor.id) {
    const guestId = String(req.actor.id);
    return {
      type: "guest",
      id: guestId,
      where: { guestSessionId: guestId, owner: null },
      createOwnerFields: { owner: null, guestSessionId: guestId },
      owns: (inv) =>
        Boolean(!inv.owner && inv.guestSessionId && String(inv.guestSessionId) === guestId),
    };
  }
  return null;
}

function normalizeStatus(status, fallback = "draft") {
  if (!status) return fallback;
  const s = String(status).trim().toLowerCase();
  return VALID_STATUSES.has(s) ? s : fallback;
}

function computeTotals(items = [], taxPercent = 0) {
  const safe = Array.isArray(items) ? items.filter(Boolean) : [];
  const subtotal = safe.reduce(
    (sum, item) => sum + Number(item.qty || 0) * Number(item.unitPrice || 0),
    0
  );
  const tax = (subtotal * Number(taxPercent || 0)) / 100;
  const total = subtotal + tax;
  return { subtotal, tax, total };
}

function parseItemField(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val;

  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return [];
    }
  }

  return [];
}

function isUuidString(val) {
  return (
    typeof val === "string" &&
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      val
    )
  );
}

function uploadedFilesToUrls(req) {
  const urls = {};
  if (!req.files) return urls;

  const mapping = {
    logoName: "logoDataUrl",
    stampName: "stampDataUrl",
    signatureNameMeta: "signatureDataUrl",
    logo: "logoDataUrl",
    stamp: "stampDataUrl",
    signature: "signatureDataUrl",
  };

  Object.keys(mapping).forEach((field) => {
    const arr = req.files[field];
    if (Array.isArray(arr) && arr[0]) {
      const filename =
        arr[0].filename || (arr[0].path && path.basename(arr[0].path));
      if (filename) {
        urls[mapping[field]] = `${API_BASE}/uploads/${filename}`;
      }
    }
  });

  return urls;
}

function sanitizeItems(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems : [];

  return items
    .map((item, index) => ({
      id: item?.id ? String(item.id) : String(index + 1),
      description:
        typeof item?.description === "string" ? item.description.trim() : "",
      qty: Number(item?.qty ?? 1),
      unitPrice: Number(item?.unitPrice ?? 0),
    }))
    .filter((item) => item.description.length > 0)
    .map((item) => ({
      ...item,
      qty: Number.isFinite(item.qty) && item.qty > 0 ? item.qty : 1,
      unitPrice:
        Number.isFinite(item.unitPrice) && item.unitPrice >= 0
          ? item.unitPrice
          : 0,
    }));
}

function normalizeClient(clientValue) {
  if (typeof clientValue === "string" && clientValue.trim()) {
    return {
      name: clientValue.trim(),
      email: "",
      address: "",
      phone: "",
    };
  }

  if (clientValue && typeof clientValue === "object") {
    return {
      name: clientValue.name ? String(clientValue.name).trim() : "",
      email: clientValue.email ? String(clientValue.email).trim() : "",
      address: clientValue.address ? String(clientValue.address).trim() : "",
      phone: clientValue.phone ? String(clientValue.phone).trim() : "",
    };
  }

  return {
    name: "",
    email: "",
    address: "",
    phone: "",
  };
}

async function generateUniqueInvoiceNumber(attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    const ts = Date.now().toString();
    const suffix = Math.floor(Math.random() * 900000)
      .toString()
      .padStart(6, "0");
    const candidate = `INV-${ts.slice(-6)}-${suffix}`;

    const exists = await prisma.invoice.findUnique({
      where: { invoiceNumber: candidate },
      select: { id: true },
    });
    if (!exists) return candidate;

    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  return `INV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

// CREATE
export async function createInvoice(req, res) {
  try {
    const scope = getActorScope(req);
    if (!scope) {
      return res.status(401).json({
        success: false,
        message: "Authentication or guest session required",
      });
    }

    const body = req.body || {};

    const parsedItems = Array.isArray(body.items)
      ? body.items
      : parseItemField(body.items);

    const items = sanitizeItems(parsedItems);

    if (!items.length) {
      return res.status(400).json({
        success: false,
        message: "At least one invoice item with a description is required.",
      });
    }

    const taxPercent = Number(
      body.taxPercent ?? body.tax ?? body.defaultTaxPercent ?? 0
    );

    const totals = computeTotals(items, taxPercent);
    const fileUrls = uploadedFilesToUrls(req);

    const invoiceNumberProvided =
      typeof body.invoiceNumber === "string" && body.invoiceNumber.trim()
        ? String(body.invoiceNumber).trim()
        : null;

    if (invoiceNumberProvided) {
      const duplicate = await prisma.invoice.findUnique({
        where: { invoiceNumber: invoiceNumberProvided },
        select: { id: true },
      });

      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: "Invoice number already exists",
        });
      }
    }

    let invoiceNumber =
      invoiceNumberProvided || (await generateUniqueInvoiceNumber());

    const baseData = {
      ...scope.createOwnerFields,
      issueDate: body.issueDate || new Date().toISOString().slice(0, 10),
      dueDate: body.dueDate || "",
      fromBusinessName: body.fromBusinessName || "",
      fromEmail: body.fromEmail || "",
      fromAddress: body.fromAddress || "",
      fromPhone: body.fromPhone || "",
      fromTaxId: body.fromTaxId || body.fromGst || "",
      client: normalizeClient(body.client),
      items,
      subtotal: totals.subtotal,
      tax: totals.tax,
      total: totals.total,
      currency: body.currency || "USD",
      status: normalizeStatus(body.status, "draft"),
      taxPercent,
      logoDataUrl:
        fileUrls.logoDataUrl || body.logoDataUrl || body.logo || null,
      stampDataUrl:
        fileUrls.stampDataUrl || body.stampDataUrl || body.stamp || null,
      signatureDataUrl:
        fileUrls.signatureDataUrl ||
        body.signatureDataUrl ||
        body.signature ||
        null,
      signatureName: body.signatureName || "",
      signatureTitle: body.signatureTitle || "",
      notes: body.notes || body.aiSource || "",
    };

    let saved = null;
    let attempts = 0;

    while (attempts < 6) {
      try {
        saved = await prisma.invoice.create({
          data: {
            ...baseData,
            invoiceNumber,
          },
        });
        break;
      } catch (err) {
        if (err?.code === "P2002" && !invoiceNumberProvided) {
          attempts++;
          invoiceNumber = await generateUniqueInvoiceNumber();
          continue;
        }
        if (err?.code === "P2002") {
          return res.status(409).json({
            success: false,
            message: "Invoice number already exists",
          });
        }
        throw err;
      }
    }

    if (!saved) {
      return res.status(500).json({
        success: false,
        message: "Failed to create invoice",
      });
    }

    return res.status(201).json({
      success: true,
      message: "Invoice created",
      data: serializeInvoice(saved),
    });
  } catch (err) {
    console.error("createInvoice error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
      detail: err?.message || String(err),
    });
  }
}

// GET ALL
export async function getInvoices(req, res) {
  try {
    const scope = getActorScope(req);
    if (!scope) {
      return res.status(401).json({
        success: false,
        message: "Authentication or guest session required.",
      });
    }

    const where = { ...scope.where };

    if (req.query.status) where.status = String(req.query.status).toLowerCase();
    if (req.query.invoiceNumber)
      where.invoiceNumber = String(req.query.invoiceNumber);

    let invoices = await prisma.invoice.findMany({
      where,
      orderBy: { createdAt: "desc" },
    });

    if (req.query.search) {
      const search = String(req.query.search).trim().toLowerCase();
      invoices = invoices.filter((inv) => {
        const client =
          inv.client && typeof inv.client === "object" ? inv.client : {};
        return (
          String(inv.fromEmail || "").toLowerCase().includes(search) ||
          String(inv.invoiceNumber || "").toLowerCase().includes(search) ||
          String(client.name || "").toLowerCase().includes(search) ||
          String(client.email || "").toLowerCase().includes(search)
        );
      });
    }

    return res.status(200).json({
      success: true,
      data: invoices.map(serializeInvoice),
    });
  } catch (err) {
    console.error("GETINVOICE ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server Error",
    });
  }
}

// GET BY ID
export async function getInvoiceById(req, res) {
  try {
    const scope = getActorScope(req);
    if (!scope) {
      return res.status(401).json({
        success: false,
        message: "Authentication or guest session required.",
      });
    }

    const { id } = req.params;

    const inv = isUuidString(id)
      ? await prisma.invoice.findUnique({ where: { id } })
      : await prisma.invoice.findUnique({ where: { invoiceNumber: id } });

    if (!inv) {
      return res.status(404).json({
        success: false,
        message: "Invoice not found",
      });
    }

    if (!scope.owns(inv)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden",
      });
    }

    return res.status(200).json({
      success: true,
      data: serializeInvoice(inv),
    });
  } catch (err) {
    console.error("GETINVOICEBYID ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server Error",
    });
  }
}

// UPDATE
export async function updateInvoice(req, res) {
  try {
    const scope = getActorScope(req);
    if (!scope) {
      return res.status(401).json({
        success: false,
        message: "Authentication or guest session required.",
      });
    }

    const { id } = req.params;
    const body = req.body || {};

    const existing = await prisma.invoice.findFirst({
      where: isUuidString(id)
        ? { id, ...scope.where }
        : { invoiceNumber: id, ...scope.where },
    });

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Invoice not found",
      });
    }

    if (
      body.invoiceNumber &&
      String(body.invoiceNumber).trim() !== existing.invoiceNumber
    ) {
      const conflict = await prisma.invoice.findUnique({
        where: { invoiceNumber: String(body.invoiceNumber).trim() },
        select: { id: true },
      });

      if (conflict && conflict.id !== existing.id) {
        return res.status(409).json({
          success: false,
          message: "Invoice number already exists",
        });
      }
    }

    const parsedItems =
      body.items !== undefined
        ? Array.isArray(body.items)
          ? body.items
          : parseItemField(body.items)
        : existing.items;

    const items = sanitizeItems(parsedItems);

    if (!items.length) {
      return res.status(400).json({
        success: false,
        message: "At least one invoice item with a description is required.",
      });
    }

    const taxPercent = Number(
      body.taxPercent ??
        body.tax ??
        body.defaultTaxPercent ??
        existing.taxPercent ??
        0
    );

    const totals = computeTotals(items, taxPercent);
    const fileUrls = uploadedFilesToUrls(req);

    const update = {
      invoiceNumber: body.invoiceNumber
        ? String(body.invoiceNumber).trim()
        : existing.invoiceNumber,
      issueDate: body.issueDate ?? existing.issueDate,
      dueDate: body.dueDate ?? existing.dueDate,
      fromBusinessName: body.fromBusinessName ?? existing.fromBusinessName,
      fromEmail: body.fromEmail ?? existing.fromEmail,
      fromAddress: body.fromAddress ?? existing.fromAddress,
      fromPhone: body.fromPhone ?? existing.fromPhone,
      fromTaxId: body.fromTaxId ?? body.fromGst ?? existing.fromTaxId,
      client:
        body.client !== undefined
          ? normalizeClient(body.client)
          : existing.client,
      items,
      subtotal: totals.subtotal,
      tax: totals.tax,
      total: totals.total,
      currency: body.currency ?? existing.currency,
      status: normalizeStatus(body.status, existing.status),
      taxPercent,
      logoDataUrl:
        fileUrls.logoDataUrl ??
        body.logoDataUrl ??
        body.logo ??
        existing.logoDataUrl,
      stampDataUrl:
        fileUrls.stampDataUrl ??
        body.stampDataUrl ??
        body.stamp ??
        existing.stampDataUrl,
      signatureDataUrl:
        fileUrls.signatureDataUrl ??
        body.signatureDataUrl ??
        body.signature ??
        existing.signatureDataUrl,
      signatureName: body.signatureName ?? existing.signatureName,
      signatureTitle: body.signatureTitle ?? existing.signatureTitle,
      notes: body.notes ?? body.aiSource ?? existing.notes,
    };

    const updated = await prisma.invoice.update({
      where: { id: existing.id },
      data: update,
    });

    return res.status(200).json({
      success: true,
      message: "Invoice updated",
      data: serializeInvoice(updated),
    });
  } catch (err) {
    console.error("updateInvoice error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
      detail: err?.message || String(err),
    });
  }
}

// DELETE
export async function deleteInvoice(req, res) {
  try {
    const scope = getActorScope(req);
    if (!scope) {
      return res.status(401).json({
        success: false,
        message: "Authentication or guest session required.",
      });
    }

    const { id } = req.params;

    const found = await prisma.invoice.findFirst({
      where: isUuidString(id)
        ? { id, ...scope.where }
        : { invoiceNumber: id, ...scope.where },
      select: { id: true },
    });

    if (!found) {
      return res.status(404).json({
        success: false,
        message: "Invoice not found",
      });
    }

    await prisma.invoice.delete({ where: { id: found.id } });

    return res.status(200).json({
      success: true,
      message: "Invoice deleted",
    });
  } catch (err) {
    console.error("DELETEINVOICE ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Server Error",
    });
  }
}
