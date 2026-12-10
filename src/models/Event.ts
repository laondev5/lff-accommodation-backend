import { Schema, model, models } from "mongoose";
import { GENDER_POLICIES } from "./Accommodation";

const schema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    // Draft events are ignored by pricing/availability.
    isActive: { type: Boolean, default: true },
    // During an event ONLY accommodations listed here with isAvailable=true can be booked, at this price per day.
    accommodations: [
      {
        _id: false,
        accommodation: { type: Schema.Types.ObjectId, ref: "Accommodation", required: true },
        isAvailable: { type: Boolean, default: true },
        pricePerDay: { type: Number, required: true, min: 0 },
        // Per-event override; null inherits the accommodation's own policy.
        genderPolicy: { type: String, enum: GENDER_POLICIES, default: null },
        // How an event site sells this tier — per head or the whole unit once.
        // null lets the event site infer it from the room's capacity.
        pricingMode: { type: String, enum: ["per_person", "flat"], default: null },
      },
    ],
  },
  { timestamps: true },
);
schema.index({ startDate: 1, endDate: 1 });
export const Event = models.Event || model("Event", schema);
