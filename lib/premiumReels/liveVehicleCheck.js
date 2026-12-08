import { brandTemplate } from "./templates.js";
import { fetchRent2BuyVehicle, fetchVanFinanceVehicle, isActiveInCrm, isActiveInVanFinanceCrm, priceFingerprint, vanFinanceFingerprint } from "./stock.js";

// Live availability and price checks, by the source a brand template names in `liveSource`.
const LIVE_CHECKS = Object.freeze({ "rent2buy-website": rent2buyLiveCheck, "vanfinance-website": vanFinanceLiveCheck });

export async function liveVehicleCheck(supabase, brand, registration) {
  const entry = brandTemplate(brand);
  const check = LIVE_CHECKS[entry.current?.liveSource];
  if (!check) throw Object.assign(new Error(`${entry.label} vehicles cannot be rendered until its template is approved.`), { status: 409, code: "template_not_ready" });
  return check(supabase, registration);
}

/** The Reel's photograph: the first listing photograph, for every brand (website and legacy Reel rule). */
export function primaryPhoto(photos) {
  return Array.isArray(photos) && photos.length ? photos[0] : null;
}

async function rent2buyLiveCheck(supabase, registration) {
  const vehicle = await fetchRent2BuyVehicle(registration);
  const activeInCrm = await isActiveInCrm(supabase, vehicle.registration);
  const problems = [];
  if (!vehicle.available) problems.push(`The Rent2Buy website shows ${vehicle.registration} as "${vehicle.stockStatus || "unknown"}", not available.`);
  if (!activeInCrm) problems.push(`${vehicle.registration} is not active in the CRM's Rent2Buy stock.`);
  if (!(vehicle.monthlyExVat > 0) || !(vehicle.initialExVat > 0) || !(vehicle.termMonths > 0)) problems.push("The website does not show a complete monthly rental, initial rental and term.");
  if (!vehicle.photos.length) problems.push("No listing photograph was found on the van page.");
  return { vehicle, activeInCrm, problems, renderable: problems.length === 0, fingerprint: priceFingerprint(vehicle), primary: primaryPhoto(vehicle.photos) };
}

async function vanFinanceLiveCheck(supabase, registration) {
  const vehicle = await fetchVanFinanceVehicle(registration);
  const activeInCrm = await isActiveInVanFinanceCrm(supabase, vehicle.registration);
  const problems = [];
  if (!vehicle.available) problems.push(`The Van Finance Company website shows ${vehicle.registration} as "${vehicle.stockStatus || "unknown"}", not available.`);
  if (!activeInCrm) problems.push(`${vehicle.registration} is not active in the CRM's Van Finance stock.`);
  if (!vehicle.retail || !vehicle.monthly) problems.push("The website does not show both a retail price and a monthly finance figure.");
  if (!vehicle.vat) problems.push("The website does not show the vehicle's VAT treatment.");
  if (!vehicle.example) problems.push("The van page's finance example (term, deposit, total payable) could not be read.");
  if (!vehicle.photos.length) problems.push("No listing photograph was found on the van page.");
  return { vehicle, activeInCrm, problems, renderable: problems.length === 0, fingerprint: vanFinanceFingerprint(vehicle), primary: primaryPhoto(vehicle.photos) };
}
