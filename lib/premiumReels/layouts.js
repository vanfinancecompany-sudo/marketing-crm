// Opening layouts, by the id a brand template names in `layout`. The pipeline (photo preparation,
// frame rendering, matched encoding, seam check, stream-copy join, verification, cleanup) is shared
// by every brand; a layout supplies only what is specific to one opening design:
//   create(...)        builds the opening ({ frames, fps, width, height, svgAt, grainOpacityAt, ... })
//   fitPhoto(aspect)   the photo box for a given aspect (contain fit: whole photo, never cropped)
//   maxPush            largest scale the photo reaches during its push-in (sizes the scaled photo)
//   shadowSvgs(...)    pre-blurred shadow layers for the photo and price panel
//   normaliseVehicle   validates and shapes the vehicle fields the layout displays
//
import { createRent2BuyIntro, fitPhoto, INTRO_FRAMES, MAX_PUSH, shadowSvgs } from "./rent2buyIntro.js";
import { createVanFinanceIntro, fitVfcPhoto, VFC_INTRO_FRAMES, VFC_MAX_PUSH, vfcShadowSvgs } from "./vanfinanceIntro.js";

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

/** Van Finance V1 fields: the website's retail price, VAT treatment, monthly finance figure and the van
 *  page's calculator example must all be present (they are shown as the site shows them). */
export function normaliseVanFinanceVehicle(vehicle) {
  const required = ["make", "model", "retail", "monthly"];
  for (const field of required) {
    if (!String(vehicle?.[field] ?? "").trim()) {
      throw Object.assign(new Error(`Vehicle is missing ${field}.`), { status: 422, code: "vehicle_incomplete" });
    }
  }
  const money = /^£\d{1,3}(,\d{3})*(\.\d{2})?$/;
  if (!money.test(vehicle.retail) || !money.test(vehicle.monthly)) {
    throw Object.assign(new Error("Vehicle prices must be whole pound amounts as the website shows them."), { status: 422, code: "vehicle_prices_invalid" });
  }
  const ex = vehicle.example || {};
  if (!(Number(ex.termMonths) > 0) || !money.test(String(ex.deposit || "")) || !money.test(String(ex.totalPayable || ""))) {
    throw Object.assign(new Error("The van page's finance example (term, deposit, total payable) is missing."), { status: 422, code: "finance_example_missing" });
  }
  if (!["plus", "none"].includes(vehicle.vat)) {
    throw Object.assign(new Error("The vehicle's VAT treatment is unknown."), { status: 422, code: "vat_unknown" });
  }
  return {
    make: String(vehicle.make),
    model: String(vehicle.model),
    derivative: String(vehicle.derivative || ""),
    year: String(vehicle.year || ""),
    mileage: String(vehicle.mileage || ""),
    transmission: String(vehicle.transmission || ""),
    fuel: String(vehicle.fuel || ""),
    retail: vehicle.retail,
    vat: vehicle.vat,
    monthly: vehicle.monthly,
    example: { termMonths: Number(ex.termMonths), deposit: ex.deposit, totalPayable: ex.totalPayable },
  };
}

export const INTRO_LAYOUTS = Object.freeze({
  "vanfinance-v1": Object.freeze({
    id: "vanfinance-v1",
    frames: VFC_INTRO_FRAMES,
    maxPush: VFC_MAX_PUSH,
    create: createVanFinanceIntro,
    fitPhoto: fitVfcPhoto,
    shadowSvgs: vfcShadowSvgs,
    normaliseVehicle: normaliseVanFinanceVehicle,
  }),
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
