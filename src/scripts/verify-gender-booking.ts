import mongoose from "mongoose";
import "../config/env";
import { connectDB } from "../config/db";
import { Accommodation } from "../models/Accommodation";
import { ApiKey } from "../models/ApiKey";
import { Booking } from "../models/Booking";
import { Event } from "../models/Event";
import { Payment } from "../models/Payment";
import { createBooking } from "../services/booking";
import { genderAvailability } from "../services/availability";
import { DAY, randomToken, sha256 } from "../utils/helpers";

/**
 * One-shot proof that a shared room is single-sex: 1 room, 2 beds.
 * - a man books one bed,
 * - a woman is refused (the only room is now a men's room),
 * - a second man is accepted (he shares the men's room).
 * Everything it creates is deleted again in the finally block.
 */
async function main() {
  await connectDB();
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() + 1);
  const end = new Date(start.getTime() + 2 * DAY);

  const acc = await Accommodation.create({
    name: "ZZ TEST segregation room",
    type: "room",
    capacity: 2,
    totalUnits: 1,
    basePricePerDay: 1000,
    genderPolicy: "mixed",
  });
  const event = await Event.create({
    name: "ZZ TEST segregation event",
    startDate: start,
    endDate: end,
    isActive: true,
    accommodations: [{ accommodation: acc._id, isAvailable: true, pricePerDay: 1000, pricingMode: "per_person" }],
  });
  const raw = `lff_test_${randomToken(8)}`;
  const key = await ApiKey.create({ name: "ZZ TEST key", prefix: raw.slice(0, 9), keyHash: sha256(raw), event: event._id });

  const visitor = (name: string, gender: "male" | "female") => ({
    name,
    email: "zz-test@example.com",
    phone: "08000000000",
    whatsapp: "08000000000",
    gender,
  });

  const results: string[] = [];
  const expect = (label: string, ok: boolean, detail = "") => {
    results.push(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  };

  try {
    const male1 = await createBooking(
      {
        accommodationId: String(acc._id),
        startDate: start,
        durationDays: 2,
        paymentMethod: "cash",
        visitor: visitor("ZZ Male One", "male"),
        bedsMale: 1,
        eventId: String(event._id),
      },
      { source: "api", apiKeyId: String(key._id) },
    );
    expect("first man is accepted", Boolean(male1.booking.code));

    const afterMale = await genderAvailability(acc._id, start, end, { totalUnits: 1, capacity: 2 });
    expect("male bed left in his room", afterMale.maleBedsLeft === 1, `male ${afterMale.maleBedsLeft}`);
    expect("no bed left for a woman", afterMale.femaleBedsLeft === 0, `female ${afterMale.femaleBedsLeft}`);

    let femaleError = "";
    try {
      await createBooking(
        {
          accommodationId: String(acc._id),
          startDate: start,
          durationDays: 2,
          paymentMethod: "cash",
          visitor: visitor("ZZ Female One", "female"),
          bedsFemale: 1,
          eventId: String(event._id),
        },
        { source: "api", apiKeyId: String(key._id) },
      );
    } catch (error) {
      femaleError = error instanceof Error ? error.message : String(error);
    }
    expect("a woman is refused the men's room", femaleError.length > 0, femaleError);

    const male2 = await createBooking(
      {
        accommodationId: String(acc._id),
        startDate: start,
        durationDays: 2,
        paymentMethod: "cash",
        visitor: visitor("ZZ Male Two", "male"),
        bedsMale: 1,
        eventId: String(event._id),
      },
      { source: "api", apiKeyId: String(key._id) },
    );
    expect("a second man shares the room", Boolean(male2.booking.code));

    const full = await genderAvailability(acc._id, start, end, { totalUnits: 1, capacity: 2 });
    expect("room full for both genders", full.maleBedsLeft === 0 && full.femaleBedsLeft === 0 && full.isFull);
  } finally {
    const bookings = await Booking.find({ accommodation: acc._id }).select("_id");
    await Payment.deleteMany({ booking: { $in: bookings.map((b) => b._id) } });
    await Booking.deleteMany({ accommodation: acc._id });
    await Event.deleteOne({ _id: event._id });
    await ApiKey.deleteOne({ _id: key._id });
    await Accommodation.deleteOne({ _id: acc._id });
  }

  console.log(results.join("\n"));
  console.log(results.every((r) => r.startsWith("PASS")) ? "\nALL PASS" : "\nFAILURES PRESENT");
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
