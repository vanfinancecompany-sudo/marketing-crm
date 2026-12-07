// Opening layouts, by the id a brand template names in `layout`. The pipeline (photo preparation,
// frame rendering, matched encoding, seam check, stream-copy join, verification, cleanup) is shared
// by every brand; a layout supplies only what is specific to one opening design:
//   create(...)        builds the opening ({ frames, fps, width, height, svgAt, grainOpacityAt, ... })
//   fitPhoto(aspect)   the photo box for a given aspect (contain fit: whole photo, never cropped)
//   maxPush            largest scale the photo reaches during its push-in (sizes the scaled photo)
//   shadowSvgs(...)    pre-blurred shadow layers for the photo and price panel
//   normaliseVehicle   validates and shapes the vehicle fields the layout displays
//
// The Van Finance Company opening is added here as its own module once its design, master
// commercial and finance wording are approved. Nothing for it is invented in advance.
import { createRent2BuyIntro, fitPhoto, INTRO_FRAMES, MAX_PUSH, shadowSvgs } from "./rent2buyIntro.js";

/** Rent2Buy V1 fields: monthly and initial rental ex VAT and the term must be present and positive. */
export function normaliseRent2BuyVehicle(vehicle) {
  const required = ["make", "model", "monthlyExVat", "initialExVat", "termMonths"];
  for (const field of required) {
    if (vehicle?.[field] === undefined || vehicle?.[field] === null || vehicle?.[field] === "") {
      throw Object.assign(new Error(`Vehicle is missing ${field}.`), { status: 422, code: "vehicle_incomplete" });
    }
  }
  if (!(vehicle.monthlyExVat > 0) || !(vehicle.initialExVat > 0) || !(vehicle.termMonths > 0)) {
    throw Object.assign(new Error("Vehicle prices and term must be positive numbers."), { status: 422, code: "vehicle_prices_invalid" });
  }
  return {
    make: String(vehicle.make),
    sizeLabel: String(vehicle.sizeLabel || "Van"),
    model: String(vehicle.model),
    derivative: String(vehicle.derivative || ""),
    year: String(vehicle.year || ""),
    mileage: String(vehicle.mileage || ""),
    transmission: String(vehicle.transmission || ""),
    fuel: String(vehicle.fuel || ""),
    monthlyExVat: Number(vehicle.monthlyExVat),
    initialExVat: Number(vehicle.initialExVat),
    termMonths: Number(vehicle.termMonths),
  };
}

export const INTRO_LAYOUTS = Object.freeze({
  "rent2buy-v1": Object.freeze({
    id: "rent2buy-v1",
    frames: INTRO_FRAMES,
    maxPush: MAX_PUSH,
    create: createRent2BuyIntro,
    fitPhoto,
    shadowSvgs,
    normaliseVehicle: normaliseRent2BuyVehicle,
  }),
});

export function introLayoutFor(template) {
  const layout = INTRO_LAYOUTS[template?.layout];
  if (!layout) {
    throw Object.assign(new Error(`No opening layout "${template?.layout ?? "none"}" is available for this template.`), { status: 409, code: "template_not_ready" });
  }
  if (template.introFrames !== undefined && template.introFrames !== layout.frames) {
    throw Object.assign(new Error(`Template ${template.id} expects ${template.introFrames} opening frames but layout ${layout.id} has ${layout.frames}.`), { status: 500, code: "template_mismatch" });
  }
  return layout;
}
