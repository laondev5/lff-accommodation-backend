import { Schema, model, models } from "mongoose";

const schema = new Schema(
  {
    name: { type: String, required: true },
    prefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true },
    active: { type: Boolean, default: true },
    webhookUrl: String,
    webhookSecret: String,
    lastUsedAt: Date,
    // Set for keys generated from an event: the key can only see and book that
    // event's open accommodations, within the event's dates.
    event: { type: Schema.Types.ObjectId, ref: "Event", default: null, index: true },
    purpose: { type: String, default: "" },
  },
  { timestamps: true },
);
export const ApiKey = models.ApiKey || model("ApiKey", schema);
