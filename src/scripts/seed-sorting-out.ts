import mongoose from "mongoose";
import "../config/env";
import { connectDB } from "../config/db";
import { Accommodation } from "../models/Accommodation";
import { ApiKey } from "../models/ApiKey";
import { Booking } from "../models/Booking";
import { Event } from "../models/Event";
import { randomToken, sha256 } from "../utils/helpers";

/**
 * Seed the Sorting Out 2026 event into the accommodation platform.
 *
 * Idempotent: tiers are matched by name, so re-running refreshes prices,
 * capacities and the event's open list without duplicating anything. The
 * event API key is only minted when the event has no active key — pass
 * `--rotate` to replace an existing one (the raw key is shown once).
 *
 * Prices are the retreat totals (see the CRM's ACCOMMODATION_SEED) divided
 * across the two nights of the event.
 */

const EVENT_NAME = "Sorting Out January 2027";
/** Earlier runs seeded an October event; rename it in place so the API key stays valid. */
const LEGACY_EVENT_NAMES = ["Sorting Out 2026"];
const EVENT_START = new Date("2027-01-22T00:00:00.000Z");
const EVENT_END = new Date("2027-01-24T00:00:00.000Z");

const TIERS = [
  {
    name: "General hostels",
    type: "hostel" as const,
    description:
      "Shared hostel accommodation for the duration of the retreat. Covers registration, feeding and accommodation.",
    capacity: 4,
    totalUnits: 100,
    pricePerDay: 17_500,
    pricingMode: "per_person" as const,
  },
  {
    name: "Private accommodation",
    type: "other" as const,
    description:
      "For participants who live in camp or already have somewhere to stay. Covers registration and feeding.",
    capacity: 1,
    totalUnits: 200,
    pricePerDay: 17_500,
    pricingMode: "per_person" as const,
  },
  {
    name: "Pair me with someone",
    type: "room" as const,
    description: "Two participants to a room. The retreat team assigns your roommate.",
    capacity: 2,
    totalUnits: 40,
    pricePerDay: 22_500,
    pricingMode: "per_person" as const,
  },
  {
    name: "Stay alone in a room",
    type: "room" as const,
    description: "A room to yourself for the duration of the retreat.",
    capacity: 1,
    totalUnits: 40,
    pricePerDay: 37_500,
    pricingMode: "flat" as const,
  },
  {
    name: "I have someone to pair with",
    type: "room" as const,
    description:
      "A room for two people you are registering with — couples, or two friends or siblings of the same sex.",
    capacity: 2,
    totalUnits: 20,
    pricePerDay: 45_000,
    pricingMode: "flat" as const,
  },
  {
    name: "VIP lodge 1",
    type: "suite" as const,
    description: "VIP lodge suitable for a solo stay or a family of 3.",
    capacity: 3,
    totalUnits: 8,
    pricePerDay: 60_000,
    pricingMode: "flat" as const,
  },
  {
    name: "VIP lodge 2",
    type: "suite" as const,
    description: "VIP lodge suitable for a stay alone or a family of 4.",
    capacity: 4,
    totalUnits: 5,
    pricePerDay: 75_000,
    pricingMode: "flat" as const,
  },
];

async function main() {
  await connectDB();
  const rotate = process.argv.includes("--rotate");

  const ids: { accommodation: mongoose.Types.ObjectId; pricePerDay: number; pricingMode: "per_person" | "flat" }[] =
    [];

  for (const tier of TIERS) {
    const existing = await Accommodation.findOne({ name: tier.name, deletedAt: null });
    const payload = {
      name: tier.name,
      description: tier.description,
      type: tier.type,
      capacity: tier.capacity,
      totalUnits: tier.totalUnits,
      basePricePerDay: tier.pricePerDay,
      genderPolicy: "mixed" as const,
    };

    let doc;
    if (existing) {
      const live = await Booking.countDocuments({
        accommodation: existing._id,
        status: { $in: ["active", "awaiting_confirmation"] },
      });
      if (live > 0) {
        console.warn(
          `! ${tier.name} has ${live} live booking(s); keeping its current capacity ${existing.capacity} x ${existing.totalUnits}.`,
        );
        await Accommodation.updateOne(
          { _id: existing._id },
          { $set: { description: tier.description, type: tier.type, basePricePerDay: tier.pricePerDay } },
        );
      } else {
        await Accommodation.updateOne({ _id: existing._id }, { $set: payload });
      }
      doc = await Accommodation.findById(existing._id);
      console.log(`updated  ${tier.name.padEnd(28)} ${tier.capacity} x ${tier.totalUnits} @ ${tier.pricePerDay}/day`);
    } else {
      doc = await Accommodation.create(payload);
      console.log(`created  ${tier.name.padEnd(28)} ${tier.capacity} x ${tier.totalUnits} @ ${tier.pricePerDay}/day`);
    }

    ids.push({ accommodation: doc!._id, pricePerDay: tier.pricePerDay, pricingMode: tier.pricingMode });
  }

  let event = await Event.findOne({ name: { $in: [EVENT_NAME, ...LEGACY_EVENT_NAMES] } });
  const eventPayload = {
    name: EVENT_NAME,
    description: "Sorting Out retreat — accommodation managed on the LFF Accommodation platform.",
    startDate: EVENT_START,
    endDate: EVENT_END,
    isActive: true,
    accommodations: ids.map((row) => ({
      accommodation: row.accommodation,
      isAvailable: true,
      pricePerDay: row.pricePerDay,
      genderPolicy: null,
      pricingMode: row.pricingMode,
    })),
  };

  if (event) {
    event.set(eventPayload);
    await event.save();
    console.log(`updated  event ${EVENT_NAME} (${event._id})`);
  } else {
    event = await Event.create(eventPayload);
    console.log(`created  event ${EVENT_NAME} (${event._id})`);
  }

  const overlapping = await Event.find({
    _id: { $ne: event._id },
    isActive: true,
    startDate: { $lt: EVENT_END },
    endDate: { $gt: EVENT_START },
  })
    .select("name startDate endDate")
    .lean();
  for (const other of overlapping) {
    console.warn(`! event "${other.name}" overlaps ${EVENT_START.toDateString()} - ${EVENT_END.toDateString()}`);
  }

  const activeKeys = await ApiKey.find({ event: event._id, active: true }).select("_id name prefix createdAt");

  if (activeKeys.length > 0 && !rotate) {
    console.log(
      `\n${activeKeys.length} active key(s) already exist for this event (${activeKeys.map((k) => k.prefix).join(", ")}).`,
    );
    console.log("The raw key cannot be shown again. Re-run with --rotate to replace it.");
    await mongoose.disconnect();
    return;
  }

  if (rotate) {
    await ApiKey.updateMany({ event: event._id }, { active: false });
  }

  const raw = `lff_live_${randomToken(24)}`;
  const webhookSecret = randomToken(16);
  await ApiKey.create({
    name: `${EVENT_NAME} - event integration`,
    prefix: raw.slice(0, 10),
    keyHash: sha256(raw),
    webhookUrl: process.env.SORTING_OUT_WEBHOOK_URL ?? "http://localhost:3100/api/webhooks/accommodation",
    webhookSecret,
    event: event._id,
    purpose: "event",
  });

  console.log("\nEvent API key minted (shown once):");
  console.log(
    JSON.stringify(
      {
        eventId: String(event._id),
        eventName: event.name,
        startDate: event.startDate,
        endDate: event.endDate,
        apiBaseUrl: `http://localhost:${process.env.PORT ?? 4000}/api/v1`,
        key: raw,
        webhookSecret,
        webhookUrl: process.env.SORTING_OUT_WEBHOOK_URL ?? "http://localhost:3100/api/webhooks/accommodation",
      },
      null,
      2,
    ),
  );

  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
