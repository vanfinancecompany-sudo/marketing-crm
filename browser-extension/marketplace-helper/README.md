# VFC Facebook Helper

This Chrome extension is the local browser bridge between the Marketing CRM and Facebook Marketplace / Facebook Groups.

## Controlled workflow

1. In Marketing CRM → Van Finance Marketplace or Rent2Buy Marketplace, choose an eligible van and press **Advertise on Marketplace**.
2. The CRM validates DealerKit vehicle data, the product-specific Marketplace price and the ordered product CMS image gallery.
3. The extension stores that one pending job and Facebook Marketplace opens.
4. **Step 1 (Vehicle for sale):** the extension fills the vehicle form and uploads the ordered CMS images. The user checks it and clicks Facebook's **Next** button.
5. **Step 2 (List in more places):** the extension ticks up to Facebook's stated limit ("You can list in up to 20 groups"; Facebook refuses a 21st) from the groups Facebook offers, using the CRM's ranked group plan: only groups whose name matches one CRM group exactly, with a consistent member count, that suit the van's product, area and the group's rules, and were not used too recently. Unrelated, unknown and ambiguous groups are never ticked. If the plan or the step is missing, nothing is ticked. The user reviews or changes the ticks and clicks Facebook's **Publish** button manually.
6. The groups ticked at the moment of Publish are sent back with the receipt, so the CRM can rotate groups between vans. A listing is only reported back as published when the helper saw that manual Publish click and the same Facebook tab then navigated to a real `/marketplace/item/...` URL.
7. The CRM records the confirmed advert and removes that van from the Marketplace to-do list.

The Marketplace listing workflow leaves Publish to the user. The extension never handles Facebook credentials or bypasses account security checks.

## Marketplace rules

- Vehicle type: `Car/Truck`
- Rent2Buy price: numeric monthly amount.
- Van Finance price: numeric cash vehicle price; the Finance description carries the monthly example and VAT wording.
- Rent2Buy model/title hook: `[model] - Visit us at Rent2BuyVans.co.uk`.
- Van Finance model/title hook: `[model/derivative] - VANFINANCECOMPANY.co.uk | Deposit from £99`.
- Body style: `Other`.
- Condition: `Very good`.
- Location: separate shuffled rotations. Rent2Buy keeps the southern-area pool; Van Finance uses an England-wide major-town/city pool.
- Interior colour: left blank.
- Description: product-specific CRM copy.
- Images: product CMS order only, lead CMS image first, never reshuffled. Facebook upload is capped at 20 and the CRM preflight stops if the matching CMS gallery is missing.

## Install locally in Microsoft Edge

Create the validated extension-only package from the repository root:

```sh
npm run package:marketplace-helper
```

1. Open `edge://extensions` in Microsoft Edge.
2. Turn on **Developer mode**.
3. Remove/disable older VFC Facebook Helper test copies so only one helper is active.
4. Choose **Load unpacked**.
5. Select the generated `dist/marketplace-helper/VFC-Facebook-Helper-v<version>` folder from the approved branch/release.

The same package also works in Chrome via `chrome://extensions`.

The selected folder must contain `manifest.json` and `background.js` directly at its root. Do not select the ZIP itself or a parent folder. The generated ZIP is flat as well: after extraction, its destination folder is ready for **Load unpacked** without another nested extension directory.

The extension is scoped to the production Marketing CRM and Facebook Marketplace vehicle creation pages.


## Facebook Groups agent

The same extension also supports the separate **Rent2Buy Facebook Groups** and **Van Finance Groups & Classifieds** CRM pages.

- Discovery runs search Facebook Groups through the user's normal logged-in browser session and return candidate group URLs/names to the CRM.
- Live checks open a controlled batch of group About pages and record visible membership/posting access, privacy, approval and advertising/link-rule evidence.
- Rent2Buy and Van Finance use separate search plans and scoring.
- Manual group post preparation opens the selected group with the CRM caption and stock image for review.
- Rent2Buy Proven/Hot renewals can run automatically once enabled in the CRM and browser. The helper uses the existing composer, checks the prepared advert before submitting, and records Facebook’s confirmation. It stops on security checks or account restrictions.
- Group discovery and membership requests are manual.
- Discovery and inspection are deliberately batched rather than running as an unattended high-frequency crawler.

The Group agent stores its candidate/check history in the browser-side Marketing CRM state in this first release. No production customer, lead or stock records are altered.


## Group pipeline logic

The CRM separates groups into:
- **New & Testing**: new discoveries and groups with adverts waiting for visibility/approval checks.
- **Proven / Hot**: at least one advert has been confirmed visible/accepted.
- **Archived**: unavailable groups or groups whose visible rules explicitly prohibit commercial/dealer/promotional posting.

When the user manually clicks Facebook's **Post** button, the helper records that posting attempt back to the CRM. The CRM can then run an acceptance check against posted registrations. Proven groups default to a 7-day repeat interval (configurable per group) and appear in the **Due again** section when ready for another advert.


## Marketplace listing renewal assistant

Version 1.2.28 includes the controlled helper on Facebook Marketplace → **Your listings**.

- **Scan all listings** automatically scrolls through Facebook's virtualised seller list, waits through the three-dot/loading pagination pauses, and accumulates each new batch instead of stopping at the first loader.
- Separates obvious Rent2Buy and Van Finance adverts using the existing Marketplace title hooks.
- Receives current stock registration snapshots when the user opens the matching Marketing CRM Marketplace lane.
- Remembers registration-to-listing links for Marketplace adverts published through the helper from this version onward.
- Flags exact registry matches as current stock or stale when a matching stock snapshot is available.
- **Find next renewable** also waits for the next Facebook batch when it reaches the loading dots, then continues searching before giving up.
- **Auto renew current filter** can automatically click Facebook's existing **Renew listing** action for every renewable advert in the selected All / Rent2Buy / Van Finance filter, with one confirmation before the run, pacing between actions, pagination waits, a Stop control and an automatic stop if Facebook reports a temporary block/rate limit.
- v1.2.28 waits for Facebook's menu portal to finish rendering and clicks the actual actionable **Renew listing** menu item rather than a nested text span, which fixes menus opening without the renewal action firing.
- Manual mode still leaves the final **Renew listing** click to the user. Auto-renew mode is explicitly opt-in from the helper panel and performs only the existing Renew action.
- The helper never deletes, marks sold, edits, boosts, publishes or creates listings. Bulk renewal only runs after the user's explicit **Auto renew current filter** confirmation.

Existing Marketplace listings that pre-date the stored listing registry can still be classified by title and stepped through for renewal, but their exact registration/stock match may show as unknown.
