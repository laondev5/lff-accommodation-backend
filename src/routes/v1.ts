import { Router } from "express";
import { z } from "zod";
import { ApiKey } from "../models/ApiKey";
import { Booking } from "../models/Booking";
import { Event } from "../models/Event";
import { Payment } from "../models/Payment";
import { genderAvailability } from "../services/availability";
import { cancelBooking, requestExtension } from "../services/booking";
import { profileUrl } from "../services/email";
import { badRequest, notFound } from "../utils/AppError";
import { extendBody, pageSchema } from "../utils/schemas";
import { bookingView, buildPublicRouter, publicBankAccounts } from "./public";

/**
 * Third-party API (`x-api-key`). Includes everything a visitor can do (shared router),
 * plus lookups by booking code, cancellations, payment status and webhook registration.
 */
export function buildV1Router() {
  const r = Router();
  r.use(buildPublicRouter("api"));

  const byCode = async (code: string) => {
    const b = await Booking.findOne({ code: code.toUpperCase() }).populate("accommodation", "name type images");
    if (!b) throw notFound("Booking");
    return b;
  };

  /**
   * The event this key was generated for, with every accommodation it left
   * open and how many units remain for the full event. This is what an event
   * booking site (the Sorting Out CRM) mirrors into its own catalogue.
   */
  r.get("/event", async (req, res) => {
    if (!req.apiKeyEventId) throw badRequest("This API key is not linked to an event", "NO_EVENT");

    const ev: any = await Event.findOne({ _id: req.apiKeyEventId, isActive: true })
      .populate("accommodations.accommodation", "name description type capacity totalUnits amenities images basePricePerDay isLocked deletedAt genderPolicy")
      .lean();
    if (!ev) throw notFound("Event");

    const open = ev.accommodations.filter(
      (a: any) => a.isAvailable && a.accommodation && !a.accommodation.isLocked && !a.accommodation.deletedAt,
    );

    const accommodations = await Promise.all(
      open.map(async (entry: any) => {
        const acc = entry.accommodation;
        const policy = entry.genderPolicy ?? acc.genderPolicy ?? "mixed";
        const occ = await genderAvailability(acc._id, ev.startDate, ev.endDate, {
          totalUnits: acc.totalUnits ?? 1,
          capacity: acc.capacity ?? 1,
        });
        return {
          id: String(acc._id),
          name: acc.name,
          description: acc.description ?? "",
          type: acc.type,
          capacity: acc.capacity ?? 1,
          totalUnits: acc.totalUnits ?? 1,
          unitsLeft: occ.unitsLeft,
          isFull: occ.isFull,
          // Beds that can still be added for each gender without mixing rooms.
          genderPolicy: policy,
          maleBedsLeft: policy === "female_only" ? 0 : occ.maleBedsLeft,
          femaleBedsLeft: policy === "male_only" ? 0 : occ.femaleBedsLeft,
          // How the event site should sell it; explicit choice wins.
          pricingMode: entry.pricingMode ?? ((acc.capacity ?? 1) > 1 ? "per_person" : "flat"),
          pricePerDay: entry.pricePerDay,
          basePricePerDay: acc.basePricePerDay,
          amenities: acc.amenities ?? [],
          images: acc.images ?? [],
        };
      }),
    );

    res.json({
      success: true,
      data: {
        event: { id: String(ev._id), name: ev.name, description: ev.description, startDate: ev.startDate, endDate: ev.endDate },
        accommodations,
      },
    });
  });

  r.get("/bookings", async (req, res) => {
    const q = pageSchema.extend({ email: z.string().email().optional(), phone: z.string().optional(), status: z.string().optional() }).parse(req.query);
    const filter: Record<string, unknown> = {};
    if (q.email) filter["visitor.email"] = q.email.toLowerCase();
    if (q.phone) filter["visitor.phone"] = q.phone;
    if (q.status) filter.status = q.status;
    const [items, total] = await Promise.all([
      Booking.find(filter).populate("accommodation", "name type images").sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit),
      Booking.countDocuments(filter),
    ]);
    const data = await Promise.all(items.map(async (b: any) => ({ ...(await bookingView(b)), profileUrl: profileUrl(b.profileToken) })));
    res.json({ success: true, data, meta: { page: q.page, limit: q.limit, total } });
  });

  r.get("/bookings/:code", async (req, res) => {
    const b: any = await byCode(req.params.code as string);
    res.json({ success: true, data: { ...(await bookingView(b)), profileUrl: profileUrl(b.profileToken) } });
  });

  r.post("/bookings/:code/extend", async (req, res) => {
    const body = extendBody.parse(req.body);
    const b = await byCode(req.params.code as string);
    const out = await requestExtension(b._id, body.extraDays, body.paymentMethod, body.callbackUrl);
    res.status(201).json({
      success: true,
      data: {
        payment: { reference: out.payment.reference, method: out.payment.method, amount: out.payment.amount, status: out.payment.status },
        authorizationUrl: out.authorizationUrl,
        quote: out.quote,
        bankAccounts: body.paymentMethod === "bank_transfer" ? await publicBankAccounts() : undefined,
      },
    });
  });

  r.post("/bookings/:code/cancel", async (req, res) => {
    const b = await byCode(req.params.code as string);
    const out = await cancelBooking(b.id, "Cancelled via API", ["pending_payment", "awaiting_confirmation"]);
    res.json({ success: true, data: { status: out.status } });
  });

  r.get("/payments/:reference", async (req, res) => {
    const p = await Payment.findOne({ reference: req.params.reference }).select("reference purpose method amount status paidAt booking extensionDays").populate("booking", "code status");
    if (!p) throw notFound("Payment");
    res.json({ success: true, data: p });
  });

  // Register where we should POST signed booking events (booking.confirmed / .expiring / .expired / .extended / .checked_out / .cancelled)
  r.put("/webhook", async (req, res) => {
    const body = z.object({ url: z.string().url().or(z.literal("")), secret: z.string().min(8).max(100) }).parse(req.body);
    await ApiKey.updateOne({ _id: req.apiKeyId }, { webhookUrl: body.url, webhookSecret: body.secret });
    res.json({ success: true, data: { url: body.url } });
  });

  return r;
}
