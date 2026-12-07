// Premium Reels: authoritative vehicle data.
//
// Rent2Buy: the browse list comes from the CRM's synced stock (rent_vehicles, active only). The
// facts that appear in a Reel come from the live Rent2Buy website at the moment of rendering, so
// a Reel always shows what customers see:
//   - /api/jasmine-rent2buy-vehicle?registration=  stock status (DealerKit overlay), monthly and
//     initial rental (ex VAT), term, year, mileage, transmission, fuel, body type, title
//   - /van-pages/<reg>  the photo gallery (JSON-LD image list, in gallery order)
// A van that is not "available" on the site, or no longer active in the CRM, cannot be rendered.

const RENT2BUY_SITE = "https://www.rent2buyvans.co.uk";
const PHOTO_HOST = "static.wixstatic.com";
const FETCH_TIMEOUT_MS = 15000;

export function normaliseRegistration(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10);
}

export function plateFor(registration) {
  const reg = normaliseRegistration(registration);
  return /^[A-Z]{2}\d{2}[A-Z]{3}$/.test(reg) ? `${reg.slice(0, 4)} ${reg.slice(4)}` : reg;
}

function money(value) {
  const match = String(value ?? "").replace(/,/g, "").match(/(\d+(?:\.\d{1,2})?)/);
  return match ? Number(match[1]) : null;
}

const titleCase = (value) => String(value || "").toLowerCase().replace(/(^|[\s/-])([a-z])/g, (m, p, c) => p + c.toUpperCase());

// Makes and the models that take a second word, as they appear in Rent2Buy titles.
const MAKES = [
  "Mercedes-Benz", "Volkswagen", "Ford", "Vauxhall", "Renault", "Peugeot", "Citroen", "Citroën", "Fiat", "Nissan",
  "Toyota", "Iveco", "MAN", "Mitsubishi", "Isuzu", "LDV", "Maxus", "Hyundai", "Kia", "Land Rover", "SsangYong", "KGM",
];
const MAKE_ALIASES = { VW: "Volkswagen", MERCEDES: "Mercedes-Benz" };
const TWO_WORD_MODELS = [
  /^Transit (Custom|Connect|Courier)\b/i,
  /^Proace (City|Max)\b/i,
  /^ID\.? ?Buzz\b/i,
  /^Deliver \d+\b/i,
  /^Tourneo (Custom|Connect|Courier)\b/i,
  /^e-?(Transit|Sprinter|Vito|Citan|Expert|Partner|Berlingo|Dispatch)\b/i,
];
const NOISE = [
  /\b\d\s?dr\b/gi,
  /\b(diesel|petrol|electric|hybrid)\b/gi,
  /\b(manual|automatic|auto)\b/gi,
  /\beuro\s?\d\b/gi,
  /\(s\/s\)/gi,
  /\(\s*\d+\s*(ps|bhp|hp|kw)\s*\)/gi,
  /\(\s*[\d.]+\s*kwh\s*\)/gi,
];

/** Splits a Rent2Buy title into make, model and a short derivative for display. */
export function parseVehicleTitle(title) {
  let rest = String(title || "").replace(/\s+/g, " ").trim();
  let make = "";
  const firstWord = rest.split(" ")[0] || "";
  const alias = MAKE_ALIASES[firstWord.toUpperCase()];
  const known = MAKES.find((candidate) => rest.toLowerCase().startsWith(`${candidate.toLowerCase()} `));
  if (known) {
    make = known === "Citroën" ? "Citroen" : known;
    rest = rest.slice(known.length).trim();
  } else if (alias) {
    make = alias;
    rest = rest.slice(firstWord.length).trim();
  } else if (firstWord) {
    make = titleCase(firstWord);
    rest = rest.slice(firstWord.length).trim();
  }
  let model = "";
  const twoWord = TWO_WORD_MODELS.map((re) => rest.match(re)).find(Boolean);
  if (twoWord) {
    model = twoWord[0];
  } else {
    model = rest.split(" ")[0] || "";
  }
  rest = rest.slice(model.length).trim();
  let derivative = rest;
  for (const pattern of NOISE) derivative = derivative.replace(pattern, " ");
  derivative = derivative.replace(/\s+/g, " ").replace(/\s+([,)])/g, "$1").trim();
  return { make, model, derivative };
}

const SIZE_LABELS = { small: "Small van", medium: "Medium van", large: "Large van", pickup: "Pickup", "pick-up": "Pickup" };

export function sizeLabelFor(bodyType) {
  const key = String(bodyType || "").trim().toLowerCase();
  return SIZE_LABELS[key] || (key ? `${titleCase(key)} van` : "Van");
}

function withTimeout(fetchImpl, url, init = {}) {
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

/** Original-size gallery photographs from the van page's JSON-LD (gallery order). */
export function galleryFromVanPage(html) {
  const photos = [];
  const seen = new Set();
  const scripts = String(html || "").matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g);
  for (const [, body] of scripts) {
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      continue;
    }
    const nodes = Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
    for (const node of nodes) {
      const images = Array.isArray(node?.image) ? node.image : node?.image ? [node.image] : [];
      for (const raw of images) {
        const url = typeof raw === "string" ? raw : raw?.url;
        const match = String(url || "").match(/static\.wixstatic\.com\/media\/([A-Za-z0-9_]+~mv2\.(jpe?g|png|webp))/);
        if (!match || seen.has(match[1])) continue;
        seen.add(match[1]);
        const isPng = match[2] === "png";
        photos.push({
          id: match[1],
          url: `https://${PHOTO_HOST}/media/${match[1]}`,
          thumb: `https://${PHOTO_HOST}/media/${match[1]}/v1/fit/w_320,h_240,q_80/${match[1]}`,
          // Listing heroes are PNGs with the "Rent2Buy | NO CREDIT CHECK" banner baked in; never the default.
          kind: isPng ? "listing_hero" : "gallery",
        });
      }
    }
  }
  return photos;
}

export function isAllowedPhotoUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === PHOTO_HOST && /^\/media\/[A-Za-z0-9_]+~mv2\.(jpe?g|png|webp)$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** The vehicle as the live Rent2Buy website shows it now. Throws if it cannot be confirmed. */
export async function fetchRent2BuyVehicle(registration, { fetchImpl = fetch } = {}) {
  const reg = normaliseRegistration(registration);
  if (!reg) throw Object.assign(new Error("A registration is required."), { status: 400 });
  const [vehicleResponse, pageResponse] = await Promise.all([
    withTimeout(fetchImpl, `${RENT2BUY_SITE}/api/jasmine-rent2buy-vehicle?registration=${encodeURIComponent(reg)}`, { headers: { Accept: "application/json" }, cache: "no-store" }),
    withTimeout(fetchImpl, `${RENT2BUY_SITE}/van-pages/${encodeURIComponent(reg)}`, { headers: { Accept: "text/html" }, cache: "no-store" }),
  ]);
  if (vehicleResponse.status === 404) {
    throw Object.assign(new Error(`${reg} is not currently advertised on the Rent2Buy website.`), { status: 409, code: "not_advertised" });
  }
  if (!vehicleResponse.ok) throw Object.assign(new Error(`The Rent2Buy website did not confirm ${reg} (HTTP ${vehicleResponse.status}).`), { status: 502, code: "site_unavailable" });
  const payload = await vehicleResponse.json();
  const v = payload?.vehicle;
  if (!v) throw Object.assign(new Error(`${reg} is not currently advertised on the Rent2Buy website.`), { status: 409, code: "not_advertised" });
  const html = pageResponse.ok ? await pageResponse.text() : "";
  const photos = galleryFromVanPage(html);
  const parsed = parseVehicleTitle(v.title);
  const monthlyExVat = money(v.pricing?.rent2buy_monthly ?? v.pricing?.monthly_rental);
  const initialExVat = money(v.pricing?.rent2buy_initial ?? v.pricing?.initial_rental);
  const mileageNumber = money(v.mileage);
  const stockStatus = String(v.stock_status || "").toLowerCase();
  return {
    brand: "rent2buy",
    registration: reg,
    plate: plateFor(reg),
    title: String(v.title || reg),
    make: parsed.make,
    model: parsed.model,
    derivative: parsed.derivative,
    sizeLabel: sizeLabelFor(v.body_type),
    year: String(v.year || ""),
    mileage: mileageNumber ? `${mileageNumber.toLocaleString("en-GB")} miles` : "",
    transmission: titleCase(v.transmission),
    fuel: titleCase(v.fuel),
    monthlyExVat,
    initialExVat,
    termMonths: Number(v.term_months) || null,
    priceBasis: "ex_vat",
    stockStatus,
    available: stockStatus === "available",
    photos,
    sourceUrl: `${RENT2BUY_SITE}/van-pages/${reg}`,
    checkedAt: new Date().toISOString(),
  };
}

/** The price and availability facts a Reel shows; a change between check and render is caught. */
export function priceFingerprint(vehicle) {
  return [vehicle.registration, vehicle.monthlyExVat, vehicle.initialExVat, vehicle.termMonths, vehicle.available ? "available" : vehicle.stockStatus].join("|");
}

export async function isActiveInCrm(supabase, registration) {
  const reg = normaliseRegistration(registration);
  const { data, error } = await supabase.from("rent_vehicles").select("registration,is_active").eq("is_active", true).limit(500);
  if (error) throw Object.assign(new Error(`CRM stock check failed: ${error.message}`), { status: 502, code: "crm_stock_unavailable" });
  return (data || []).some((row) => normaliseRegistration(row.registration) === reg);
}

/** Active stock for the workspace's browse list. */
export async function listBrandStock(supabase, brand) {
  if (brand === "rent2buy") {
    const { data, error } = await supabase
      .from("rent_vehicles")
      .select("registration,picture,monthly,week,initialRental,vanDescription,is_active")
      .eq("is_active", true)
      .limit(500);
    if (error) throw Object.assign(new Error(`Rent2Buy stock could not be loaded: ${error.message}`), { status: 502 });
    return (data || [])
      .map((row) => ({
        registration: normaliseRegistration(row.registration),
        plate: plateFor(row.registration),
        title: String(row.vanDescription || "").split(/\r?\n/)[0].trim() || normaliseRegistration(row.registration),
        monthly: String(row.monthly || "").trim(),
        initialRental: String(row.initialRental || "").trim(),
        term: String(row.week || "").trim(),
        thumbnail: String(row.picture || "").trim(),
      }))
      .filter((row) => row.registration)
      .sort((a, b) => a.title.localeCompare(b.title));
  }
  if (brand === "vanfinance") {
    const { data, error } = await supabase
      .from("facebook_adverts")
      .select("title,picture,price,vat,salePrice,vanDescription,is_active")
      .eq("is_active", true)
      .limit(500);
    if (error) throw Object.assign(new Error(`Van Finance stock could not be loaded: ${error.message}`), { status: 502 });
    return (data || [])
      .map((row) => ({
        registration: normaliseRegistration(row.title),
        plate: plateFor(row.title),
        title: String(row.vanDescription || "").split(/\r?\n/)[0].trim() || normaliseRegistration(row.title),
        price: String(row.salePrice || row.price || "").trim(),
        vat: String(row.vat || "").trim(),
        thumbnail: String(row.picture || "").trim(),
      }))
      .filter((row) => row.registration)
      .sort((a, b) => a.title.localeCompare(b.title));
  }
  throw Object.assign(new Error(`Unknown brand "${brand}".`), { status: 400 });
}

// ── Van Finance Company ───────────────────────────────────────────────────────────────────────
// The facts a VFC Reel shows come from www.vanfinancecompany.co.uk at the moment of rendering:
//   - /api/jasmine-vehicle?registration=  stock status, title, year, mileage, gearbox, fuel, the retail
//     price with its VAT label (finance_retail_vat, vat_status) and the monthly finance figure
//   - /vans/<reg>  the photo gallery (JSON-LD image list, first = the branded listing photo) and the
//     finance calculator's own example behind the monthly figure (term, deposit, total payable)
const VANFINANCE_SITE = "https://www.vanfinancecompany.co.uk";
const htmlText = (html) => String(html || "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const pounds = (value, pence = false) => {
  const n = money(value);
  if (n === null) return null;
  return `£${n.toLocaleString("en-GB", { minimumFractionDigits: pence && !Number.isInteger(n) ? 2 : 0, maximumFractionDigits: pence ? 2 : 0 })}`;
};

/** The van page calculator's example: the default term and the deposit and total it shows. */
export function financeExampleFromVanPage(html) {
  const text = htmlText(html);
  const term = String(html || "").match(/name="[^"]*term"[^>]*\bchecked[^>]*value="(\d+)"|name="[^"]*term"[^>]*value="(\d+)"[^>]*\bchecked/);
  const deposit = text.match(/Your deposit\s*(£[\d,]+(?:\.\d{2})?)/i);
  const total = text.match(/Total amount payable incl\. deposit\s*(£[\d,]+(?:\.\d{2})?)/i);
  const termMonths = Number(term?.[1] || term?.[2]) || null;
  if (!termMonths || !deposit || !total) return null;
  return { termMonths, deposit: pounds(deposit[1]), totalPayable: pounds(total[1], true) };
}

/** VAT treatment from the site's own labels: "+VAT" / "Plus VAT" → plus, "N/A" / "No VAT applicable" → none. */
export function vatTreatment(retailLabel, vatStatus) {
  const label = `${retailLabel || ""} ${vatStatus || ""}`.toLowerCase();
  if (/no vat|n\/a/.test(label)) return "none";
  if (/\+\s*vat|plus vat/.test(label)) return "plus";
  return null;
}

/** The vehicle as the live Van Finance Company website shows it now. Throws if it cannot be confirmed. */
export async function fetchVanFinanceVehicle(registration, { fetchImpl = fetch } = {}) {
  const reg = normaliseRegistration(registration);
  if (!reg) throw Object.assign(new Error("A registration is required."), { status: 400 });
  const [vehicleResponse, pageResponse] = await Promise.all([
    withTimeout(fetchImpl, `${VANFINANCE_SITE}/api/jasmine-vehicle?registration=${encodeURIComponent(reg)}`, { headers: { Accept: "application/json" }, cache: "no-store" }),
    withTimeout(fetchImpl, `${VANFINANCE_SITE}/vans/${encodeURIComponent(reg.toLowerCase())}`, { headers: { Accept: "text/html" }, cache: "no-store" }),
  ]);
  if (vehicleResponse.status === 404) {
    throw Object.assign(new Error(`${reg} is not currently advertised on the Van Finance Company website.`), { status: 409, code: "not_advertised" });
  }
  if (!vehicleResponse.ok) throw Object.assign(new Error(`The Van Finance Company website did not confirm ${reg} (HTTP ${vehicleResponse.status}).`), { status: 502, code: "site_unavailable" });
  const v = (await vehicleResponse.json())?.vehicle;
  if (!v) throw Object.assign(new Error(`${reg} is not currently advertised on the Van Finance Company website.`), { status: 409, code: "not_advertised" });
  const html = pageResponse.ok ? await pageResponse.text() : "";
  const parsed = parseVehicleTitle(v.title);
  const mileageNumber = money(v.mileage);
  const stockStatus = String(v.stock_status || "").toLowerCase();
  return {
    brand: "vanfinance",
    registration: reg,
    plate: plateFor(reg),
    title: String(v.title || reg),
    make: parsed.make,
    model: parsed.model,
    derivative: parsed.derivative,
    year: String(v.year || ""),
    mileage: mileageNumber ? `${mileageNumber.toLocaleString("en-GB")} miles` : "",
    transmission: titleCase(v.transmission),
    fuel: titleCase(v.fuel),
    retail: pounds(v.pricing?.finance_retail_vat),
    vat: vatTreatment(v.pricing?.finance_retail_vat, v.vat_status),
    monthly: pounds(v.pricing?.finance_monthly),
    example: financeExampleFromVanPage(html),
    stockStatus,
    available: stockStatus === "available",
    photos: galleryFromVanPage(html),
    sourceUrl: `${VANFINANCE_SITE}/vans/${reg.toLowerCase()}`,
    checkedAt: new Date().toISOString(),
  };
}

export function vanFinanceFingerprint(vehicle) {
  const ex = vehicle.example || {};
  return [vehicle.registration, vehicle.retail, vehicle.vat, vehicle.monthly, ex.termMonths, ex.deposit, ex.totalPayable, vehicle.available ? "available" : vehicle.stockStatus].join("|");
}

export async function isActiveInVanFinanceCrm(supabase, registration) {
  const reg = normaliseRegistration(registration);
  const { data, error } = await supabase.from("facebook_adverts").select("title,is_active").eq("is_active", true).limit(500);
  if (error) throw Object.assign(new Error(`CRM stock check failed: ${error.message}`), { status: 502, code: "crm_stock_unavailable" });
  return (data || []).some((row) => normaliseRegistration(row.title) === reg);
}
