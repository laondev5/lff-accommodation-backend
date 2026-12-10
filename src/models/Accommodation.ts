import { Schema, model, models } from "mongoose";

export const ACCOMMODATION_TYPES = ["room", "suite", "apartment", "hostel", "other"] as const;

/**
 * Who may occupy a unit. `mixed` means rooms are split by the gender of the
 * first guests booked into them (men and women never share an unrelated
 * room); the other two reserve the whole accommodation for one gender.
 */
export const GENDER_POLICIES = ["mixed", "male_only", "female_only"] as const;
export type GenderPolicy = (typeof GENDER_POLICIES)[number];

const schema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    genderPolicy: { type: String, enum: GENDER_POLICIES, default: "mixed" },
    description: { type: String, default: "" },
    type: { type: String, enum: ACCOMMODATION_TYPES, default: "room" },
    capacity: { type: Number, required: true, min: 1, default: 1 }, // people per unit
    totalUnits: { type: Number, required: true, min: 1, default: 1 }, // rooms/units on offer (e.g. 6 rooms of 4 beds); full when all are taken
    amenities: [String],
    images: [String],
    basePricePerDay: { type: Number, required: true, min: 0 },
    isLocked: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null, index: true },
  },
  { timestamps: true },
);
export const Accommodation = models.Accommodation || model("Accommodation", schema);
