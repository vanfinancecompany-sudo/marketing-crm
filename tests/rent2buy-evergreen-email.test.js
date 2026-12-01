import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { previewTemplate } from "../api/marketing-email-templates.js";
import { normalizePremiumBlockSettings, premiumCampaignBrand } from "../lib/marketingEmailPremiumCampaign.js";

const fail = (message) => { throw new Error(message); };

function rentRow(index) {
  const plate = `KS${20 + index}WGY`;
  return {
    id: `rent-${index}`,
    created_at: "2026-11-30T09:00:00Z",
    registration: plate,
    picture: `https://images.example/r2b-${index}.jpg`,
    monthly: `£${600 + index * 10} + VAT`,
    week: "",
    initialRental: "£1,000 + VAT",
    vanDescription: `Renault Trafic SL28 Business+ dCi ${index}`,
    vanSpec: `YEAR: 2023\nMILEAGE: 1${index},000\nEURO STATUS: EURO 6`,
    webLink: `https://www.rent2buyvans.co.uk/van-pages/${plate.toLowerCase()}`,
    is_active: true,
  };
}

function supabaseWithRentStock(count) {
  const rows = { rent_vehicles: Array.from({ length: count }, (_, index) => rentRow(index + 1)), facebook_adverts: [] };
  return { from(table) { return { select() { return this; }, eq() { return this; }, limit() { return Promise.resolve({ data: rows[table] || [], error: null }); } }; } };
}

function rent2BuyTemplate(vehicleCount = 4) {
  const blocks = [
    { type: "campaign_hero", settings: { theme: "rent2buy", eyebrow: "RENT2BUY VANS", headline: "RENT IT. DRIVE IT. OWN IT.", subheadline: "NO CREDIT CHECK", supporting_text: "Your next van. Your road to ownership.", button_text: "VIEW RENT2BUY VANS", button_url: "https://www.rent2buyvans.co.uk/view-all-vans", show_image: "yes", image_url: "", image_alt: "Rent2Buy Vans branded van", show_partner_logo: "no", partner_logo_url: "", partner_logo_alt: "" } },
    { type: "usp_panel", settings: { heading: "", item_1_icon: "none", item_1_title: "NO CREDIT CHECK", item_1_text: "Based on affordability", item_2_icon: "none", item_2_title: "INITIAL RENTAL FROM £1,000 + VAT", item_2_text: "Then a fixed monthly rental", item_3_icon: "none", item_3_title: "FLEXIBLE RENTAL TERMS", item_3_text: "Choose the van that suits you", item_4_icon: "none", item_4_title: "RENT TOWARDS OWNERSHIP", item_4_text: "Final purchase just £99" } },
    { type: "vehicle_grid", settings: { heading: "AVAILABLE NOW", intro_text: "", number_of_vehicles: vehicleCount, layout: "two_column", product_mode: "rent2buy", source_mode: "selected", top_padding: 0, placeholder_note: "", selected_vehicles: Array.from({ length: vehicleCount }, (_, item) => ({ snapshot_status: "unresolved", selection_id: `rent2buy:rent-${item + 1}`, source_id: `rent-${item + 1}`, registration: "", title: "", image_override_url: "" })) } },
    { type: "campaign_cta", settings: { heading: "YOUR ROAD TO OWNERSHIP", body: "Apply online in minutes.", button_text: "APPLY NOW", button_url: "https://www.rent2buyvans.co.uk/apply-for-no-credit-check-rent2buy-vans", secondary_text: "Prefer to talk? Call 0330 133 6376" } },
  ].map((block, index) => ({ id: `block-${index + 1}`, type: block.type, position: index + 1, enabled: true, settings: block.settings }));
  return {
    name: "Rent2Buy Vans | Evergreen", category: "finance_offer", default_subject: "Rent it. Drive it. Own it.", preview_text: "No credit check.", hero_heading: "",
    footer: "Rent2Buy Vans is operated by Vansco Ltd.", brand_colour: "#d81e36", secondary_colour: "#0b0b0d", company_name: "Rent2Buy Vans",
    master_layout: "finance_offer", content_blocks: blocks,
  };
}

test("the hero theme accepts Rent2Buy and still defaults to the original Van Finance Company design", () => {
  assert.equal(normalizePremiumBlockSettings("campaign_hero", { headline: "X", theme: "rent2buy" }, true, fail).theme, "rent2buy");
  assert.equal(normalizePremiumBlockSettings("campaign_hero", { headline: "X" }, true, fail).theme, "black_friday");
  assert.throws(() => normalizePremiumBlockSettings("campaign_hero", { headline: "X", theme: "halloween" }, true, fail), /not supported/);
  assert.equal(premiumCampaignBrand([{ type: "campaign_hero", settings: { theme: "rent2buy" } }]).website, "https://www.rent2buyvans.co.uk");
  assert.equal(premiumCampaignBrand([{ type: "campaign_hero", settings: {} }]).website, "https://www.vanfinancecompany.co.uk");
  assert.equal(premiumCampaignBrand([]).website, "https://www.vanfinancecompany.co.uk");
  // The designer's editable Company name selects the brand without any hidden setting.
  assert.equal(premiumCampaignBrand([{ type: "campaign_hero", settings: { theme: "black_friday" } }], "Rent2Buy Vans").website, "https://www.rent2buyvans.co.uk");
  assert.equal(premiumCampaignBrand([], "Rent 2 Buy Vans").website, "https://www.rent2buyvans.co.uk");
  assert.equal(premiumCampaignBrand([], "Van Finance Company").website, "https://www.vanfinancecompany.co.uk");
});

test("a template saved with Company name 'Rent2Buy Vans' and the default theme is Rent2Buy-branded", async () => {
  const template = rent2BuyTemplate(1);
  template.content_blocks[0].settings.theme = "black_friday";
  const { preview } = await previewTemplate(supabaseWithRentStock(2), { template });
  assert.doesNotMatch(preview.html, /vanfinancecompany\.co\.uk/i);
  assert.match(preview.html, /https:\/\/www\.rent2buyvans\.co\.uk\/view-all-vans/);
});

test("a Rent2Buy email is Rent2Buy-branded throughout: links, header, footer and artwork", async () => {
  const { preview } = await previewTemplate(supabaseWithRentStock(6), { template: rent2BuyTemplate(4) });
  const html = preview.html;
  assert.doesNotMatch(html, /vanfinancecompany\.co\.uk/i, "no Van Finance Company links or addresses");
  assert.doesNotMatch(html, /AutoGuard|autoguard-warranties-logo|black-friday-2026\/hero-van/i, "no VFC artwork");
  for (const path of ["/view-all-vans", "/eligibility", "/contact", "/data-protection-policy"]) assert.ok(html.includes(`https://www.rent2buyvans.co.uk${path}`), path);
  assert.match(html, /\/email-assets\/rent2buy-evergreen\/hero-van\.jpg/);
  assert.match(html, /RENT IT\. DRIVE IT\. OWN IT\./);
  assert.match(html, /NO CREDIT CHECK/);
  assert.match(html, /RENT2BUY <\/span><\/span><span style="color:#d81e36;"[^>]*>VANS<\/span>/, "Rent2Buy wordmark");
  assert.match(html, /tel:03301336376/);
});

test("Rent2Buy vehicle cards keep the improved format: plate, specs, monthly, initial rental and View this van", async () => {
  const { preview } = await previewTemplate(supabaseWithRentStock(6), { template: rent2BuyTemplate(2) });
  const html = preview.html;
  assert.match(html, /Renault Trafic SL28 Business\+ dCi 1/);
  assert.match(html, /#f6c915[^>]*>(?:<span[^>]*>)*KS21 WGY</, "yellow registration badge");
  assert.doesNotMatch(html, /email-vehicle-title[^>]*>(?:<span[^>]*>)*KS21WGY/, "the plate is not repeated as the title");
  assert.equal((html.match(/KS21 WGY/g) || []).length, 1, "a single registration badge per van");
  assert.match(html, /2023 · 11,000 miles · Euro 6/);
  assert.match(html, /£610 \+ VAT monthly rental/);
  assert.match(html, /Initial rental: £1,000 \+ VAT/);
  assert.match(html, /View this van/);
  assert.match(html, /https:\/\/www\.rent2buyvans\.co\.uk\/van-pages\/ks21wgy/);
});

test("the Rent2Buy hero artwork is a committed, email-safe JPEG", () => {
  const file = fs.readFileSync(new URL("../public/email-assets/rent2buy-evergreen/hero-van.jpg", import.meta.url));
  assert.equal(file[0], 0xff); assert.equal(file[1], 0xd8);
  assert.ok(file.length < 200 * 1024, `hero is ${file.length} bytes`);
});
