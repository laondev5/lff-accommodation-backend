import { Types } from "mongoose";
import { Accommodation } from "../models/Accommodation";
import { Booking } from "../models/Booking";
import { Event } from "../models/Event";
import { notFound } from "../utils/AppError";
import { DAY } from "../utils/helpers";

/** Bookings that currently occupy / reserve a unit. Unpaid ones only block while their hold is valid. */
export const blockingFilter = (now = new Date()) => ({
  $or: [{ status: { $in: ["active", "awaiting_confirmation"] } }, { status: "pending_payment", holdExpiresAt: { $gt: now } }],
});

export function findConflicts(accommodationId: Types.ObjectId | string, start: Date, end: Date, excludeBookingId?: Types.ObjectId | string) {
  return Booking.find({
    accommodation: accommodationId,
    startDate: { $lt: end },
    endDate: { $gt: start },
    ...(excludeBookingId ? { _id: { $ne: excludeBookingId } } : {}),
    ...blockingFilter(),
  });
}

// ---- gender-aware room packing ----------------------------------------------------------------
//
// A unit (room) sleeps `capacity` people. Unrelated parties never share a
// room across genders: male beds pool into men's rooms, female beds into
// women's rooms, and a single mixed party (a couple or a family) keeps its
// own rooms to itself. Rooms needed = exclusive mixed rooms + ceil(men/c) +
// ceil(women/c). This is what stops a woman being offered a room a man
// already occupies, while still allowing men's and women's rooms in the same
// shared tier.

type BedSpan = {
  startDate: Date;
  endDate: Date;
  bedsMale?: number | null;
  bedsFemale?: number | null;
  visitor?: { gender?: string | null } | null;
};

export function bedsOf(b: BedSpan): { male: number; female: number } {
  const male = Number(b.bedsMale ?? 0);
  const female = Number(b.bedsFemale ?? 0);
  if (male + female > 0) return { male, female };
  const gender = b.visitor?.gender;
  if (gender === "male") return { male: 1, female: 0 };
  if (gender === "female") return { male: 0, female: 1 };
  // Legacy booking with no gender: treat it as one exclusive whole unit.
  return { male: 0, female: 0 };
}

function roomsOf(b: BedSpan, capacity: number) {
  const cap = Math.max(1, capacity);
  const { male, female } = bedsOf(b);
  if (male + female === 0) return { rooms: 1, male: 0, female: 0, exclusive: true };
  const rooms = Math.ceil((male + female) / cap);
  return { rooms, male, female, exclusive: male > 0 && female > 0 };
}

type SegmentStats = { start: number; end: number; exclusiveRooms: number; maleBeds: number; femaleBeds: number };

/** Bed and room totals for every sub-window of [from, to) in which the active set doesn't change. */
function segmentStats(spans: BedSpan[], from: Date, to: Date, capacity: number): SegmentStats[] {
  const cap = Math.max(1, capacity);
  const edges = new Set<number>([from.getTime(), to.getTime()]);
  const active: BedSpan[] = [];
  for (const s of spans) {
    const a = Math.max(s.startDate.getTime(), from.getTime());
    const b = Math.min(s.endDate.getTime(), to.getTime());
    if (a < b) {
      edges.add(a);
      edges.add(b);
      active.push(s);
    }
  }
  const ts = [...edges].sort((x, y) => x - y);
  const out: SegmentStats[] = [];
  for (let i = 0; i + 1 < ts.length; i++) {
    const t = ts[i];
    let exclusiveRooms = 0;
    let maleBeds = 0;
    let femaleBeds = 0;
    for (const s of active) {
      if (s.startDate.getTime() <= t && s.endDate.getTime() > t) {
        const r = roomsOf(s, cap);
        if (r.exclusive) exclusiveRooms += r.rooms;
        else {
          maleBeds += r.male;
          femaleBeds += r.female;
        }
      }
    }
    out.push({ start: ts[i], end: ts[i + 1], exclusiveRooms, maleBeds, femaleBeds });
  }
  return out;
}

const roomsIn = (s: SegmentStats, capacity: number) => {
  const cap = Math.max(1, capacity);
  return s.exclusiveRooms + Math.ceil(s.maleBeds / cap) + Math.ceil(s.femaleBeds / cap);
};

/** Highest number of rooms simultaneously needed inside [from, to). */
export function maxRooms(spans: BedSpan[], from: Date, to: Date, capacity: number) {
  return segmentStats(spans, from, to, capacity).reduce((max, s) => Math.max(max, roomsIn(s, capacity)), 0);
}

/**
 * Beds of one gender that can still be added without breaking segregation,
 * i.e. the tightest window's spare rooms × capacity minus beds already taken
 * by that gender.
 */
export function maxExtraBeds(spans: BedSpan[], from: Date, to: Date, capacity: number, totalUnits: number, gender: "male" | "female") {
  const cap = Math.max(1, capacity);
  const segments = segmentStats(spans, from, to, capacity);
  if (!segments.length) return Math.max(0, totalUnits * cap);

  let max = Number.POSITIVE_INFINITY;
  for (const s of segments) {
    const same = gender === "male" ? s.maleBeds : s.femaleBeds;
    const other = gender === "male" ? s.femaleBeds : s.maleBeds;
    const roomBudget = Math.max(0, totalUnits - s.exclusiveRooms - Math.ceil(other / cap));
    max = Math.min(max, roomBudget * cap - same);
  }
  return Math.max(0, max);
}

/** Time segments in which all `total` units are taken. */
export function fullSegments(spans: BedSpan[], total: number, from: Date, to: Date, capacity = 1) {
  const out: { start: Date; end: Date }[] = [];
  let openedAt: number | null = null;
  for (const s of segmentStats(spans, from, to, capacity)) {
    const full = roomsIn(s, capacity) >= total;
    if (full && openedAt === null) openedAt = s.start;
    if (!full && openedAt !== null) {
      out.push({ start: new Date(openedAt), end: new Date(s.start) });
      openedAt = null;
    }
  }
  if (openedAt !== null) out.push({ start: new Date(openedAt), end: to });
  return out;
}

export interface Occupancy {
  totalUnits: number;
  used: number;
  unitsLeft: number;
  isFull: boolean;
}

async function unitShape(accommodationId: Types.ObjectId | string, totalUnits?: number, capacity?: number) {
  if (totalUnits !== undefined && capacity !== undefined) return { totalUnits, capacity: Math.max(1, capacity) };
  const doc = await Accommodation.findById(accommodationId).select("totalUnits capacity").lean();
  return {
    totalUnits: totalUnits ?? doc?.totalUnits ?? 1,
    capacity: Math.max(1, capacity ?? doc?.capacity ?? 1),
  };
}

/** How many units are free for the whole of [start, end) (i.e. the tightest moment in that window). */
export async function occupancy(
  accommodationId: Types.ObjectId | string,
  start: Date,
  end: Date,
  opts: { totalUnits?: number; capacity?: number; excludeBookingId?: Types.ObjectId | string } = {},
): Promise<Occupancy> {
  const shape = await unitShape(accommodationId, opts.totalUnits, opts.capacity);
  const bookings = await findConflicts(accommodationId, start, end, opts.excludeBookingId)
    .select("startDate endDate bedsMale bedsFemale visitor.gender")
    .lean();
  const used = maxRooms(bookings as BedSpan[], start, end, shape.capacity);
  const unitsLeft = Math.max(shape.totalUnits - used, 0);
  return { totalUnits: shape.totalUnits, used, unitsLeft, isFull: unitsLeft <= 0 };
}

export interface GenderAvailability extends Occupancy {
  maleBedsLeft: number;
  femaleBedsLeft: number;
}

/** Unit and per-gender bed availability for a stay (used by the event catalogue). */
export async function genderAvailability(
  accommodationId: Types.ObjectId | string,
  start: Date,
  end: Date,
  opts: { totalUnits?: number; capacity?: number } = {},
): Promise<GenderAvailability> {
  const shape = await unitShape(accommodationId, opts.totalUnits, opts.capacity);
  const bookings = await findConflicts(accommodationId, start, end)
    .select("startDate endDate bedsMale bedsFemale visitor.gender")
    .lean();
  const spans = bookings as BedSpan[];
  const used = maxRooms(spans, start, end, shape.capacity);
  return {
    totalUnits: shape.totalUnits,
    used,
    unitsLeft: Math.max(shape.totalUnits - used, 0),
    isFull: used >= shape.totalUnits,
    maleBedsLeft: maxExtraBeds(spans, start, end, shape.capacity, shape.totalUnits, "male"),
    femaleBedsLeft: maxExtraBeds(spans, start, end, shape.capacity, shape.totalUnits, "female"),
  };
}

/** Units free right now for many accommodations at once (used by listings). */
export async function unitsLeftNow(accs: { _id: Types.ObjectId; totalUnits?: number; capacity?: number }[]) {
  const now = new Date();
  const probeEnd = new Date(now.getTime() + 1);
  const current = await Booking.find({
    accommodation: { $in: accs.map((a) => a._id) },
    startDate: { $lte: now },
    endDate: { $gt: now },
    ...blockingFilter(now),
  })
    .select("accommodation startDate endDate bedsMale bedsFemale visitor.gender")
    .lean();

  const byAccommodation = new Map<string, BedSpan[]>();
  for (const b of current as (BedSpan & { accommodation: Types.ObjectId })[]) {
    const key = String(b.accommodation);
    const list = byAccommodation.get(key) ?? [];
    list.push(b);
    byAccommodation.set(key, list);
  }

  return (a: { _id: Types.ObjectId; totalUnits?: number; capacity?: number }) => {
    const total = a.totalUnits ?? 1;
    const used = maxRooms(byAccommodation.get(String(a._id)) ?? [], now, probeEnd, Math.max(1, a.capacity ?? 1));
    const left = Math.max(total - used, 0);
    return { totalUnits: total, unitsLeft: left, isFull: left <= 0 };
  };
}

export interface Quote {
  accommodationId: string;
  startDate: Date;
  endDate: Date;
  durationDays: number;
  days: { date: Date; price: number; source: "base" | "event"; event?: string }[];
  total: number;
  available: boolean;
  isFull: boolean;
  totalUnits: number;
  unitsLeft: number;
  reasons: string[];
}

/**
 * Price + availability for a stay.
 * - Each 24h block is priced at the accommodation's base price, unless an active event covers it:
 *   then the accommodation must be opened for that event and the event price applies.
 * - A stay is possible only if at least one unit is free for the whole period.
 * - Locked/deleted accommodations are reported as not found so they stay invisible to visitors.
 */
export async function quote(accommodationId: string, startDate: Date, durationDays: number, opts: { excludeBookingId?: string } = {}): Promise<Quote> {
  if (!Types.ObjectId.isValid(accommodationId)) throw notFound("Accommodation");
  const acc = await Accommodation.findOne({ _id: accommodationId, deletedAt: null, isLocked: false });
  if (!acc) throw notFound("Accommodation");

  const endDate = new Date(startDate.getTime() + durationDays * DAY);
  const events = await Event.find({ isActive: true, startDate: { $lt: endDate }, endDate: { $gt: startDate } }).lean();

  const reasons = new Set<string>();
  const days: Quote["days"] = [];
  for (let i = 0; i < durationDays; i++) {
    const wStart = new Date(startDate.getTime() + i * DAY);
    const wEnd = new Date(wStart.getTime() + DAY);
    const covering = events.filter((e) => e.startDate < wEnd && e.endDate > wStart);
    if (!covering.length) {
      days.push({ date: wStart, price: acc.basePricePerDay, source: "base" });
      continue;
    }
    let price = 0;
    for (const ev of covering) {
      const entry = ev.accommodations.find((a: { accommodation: Types.ObjectId }) => a.accommodation.equals(acc._id));
      if (!entry || !entry.isAvailable) reasons.add(`Not available during "${ev.name}"`);
      else price = Math.max(price, entry.pricePerDay);
    }
    days.push({ date: wStart, price, source: "event", event: covering.map((e) => e.name).join(", ") });
  }

  const occ = await occupancy(acc._id, startDate, endDate, {
    totalUnits: acc.totalUnits ?? 1,
    capacity: acc.capacity ?? 1,
    excludeBookingId: opts.excludeBookingId,
  });
  if (occ.isFull) reasons.add("Fully booked for part of the selected period");

  return {
    accommodationId: acc.id,
    startDate,
    endDate,
    durationDays,
    days,
    total: days.reduce((s, d) => s + d.price, 0),
    available: reasons.size === 0,
    isFull: occ.isFull,
    totalUnits: occ.totalUnits,
    unitsLeft: occ.unitsLeft,
    reasons: [...reasons],
  };
}

/** Ranges (next ~6 months) in which an accommodation can't be booked — used to grey out calendars. */
export async function blockedRanges(accommodationId: string, from = new Date(), days = 180) {
  const to = new Date(from.getTime() + days * DAY);
  const [acc, bookings, events] = await Promise.all([
    Accommodation.findById(accommodationId).select("totalUnits capacity").lean(),
    Booking.find({ accommodation: accommodationId, startDate: { $lt: to }, endDate: { $gt: from }, ...blockingFilter() })
      .select("startDate endDate bedsMale bedsFemale visitor.gender")
      .lean(),
    Event.find({ isActive: true, startDate: { $lt: to }, endDate: { $gt: from } }).lean(),
  ]);
  const ranges: { start: Date; end: Date; reason: "full" | "event" }[] = fullSegments(
    bookings as BedSpan[],
    acc?.totalUnits ?? 1,
    from,
    to,
    acc?.capacity ?? 1,
  ).map((s) => ({ ...s, reason: "full" }));
  for (const ev of events) {
    const open = ev.accommodations.find((a: { accommodation: Types.ObjectId; isAvailable: boolean }) => a.accommodation.toString() === accommodationId && a.isAvailable);
    if (!open) ranges.push({ start: ev.startDate, end: ev.endDate, reason: "event" });
  }
  return ranges.sort((a, b) => a.start.getTime() - b.start.getTime());
}
